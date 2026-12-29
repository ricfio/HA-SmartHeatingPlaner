/*
 * Smart Heating Planer – thermostat card with a tap-to-edit weekly schedule.
 *
 * Reads and writes the weekly schedule directly on the thermostat via the
 * Zigbee2MQTT entities text.<name>_weekly_schedule_<day>.
 * Format per day: "00:00/18 07:00/21 13:00/20 …", the first switching point is always
 * 00:00. How many switching points and which temperature range are allowed
 * depends on the thermostat model (see PROFILES).
 *
 * Two cards:
 *  - custom:smart-heating-planer-card          thermostat + weekly schedule
 *  - custom:smart-heating-planer-compact-card  thermostat only, tapping the temperature opens the weekly schedule
 * Both show the boost button (rocket) at the bottom right if the thermostat supports boost.
 *
 * Conditions (since 1.3.0): "If entity X = value, then manual/off, optional boost,
 * optional reset". They are evaluated in the integration (conditions.py),
 * the card only edits them via the websocket API smart_heating_planer/conditions/*.
 *
 * Coupling two thermostats (since 1.4.0), two variants:
 *  - "Without group": specify a second thermostat (entity2) in the card editor.
 *    Pure card logic, no new entity – temperature/mode/boost/weekly schedule
 *    go to both thermostats, the state of the first one is displayed.
 *  - "With group": "Thermostat groups" section at the bottom of the card, creates
 *    a real climate entity via the integration (couplings.py) that combines both
 *    thermostats (attribute smart_heating_planer_group) – usable anywhere in
 *    Home Assistant, not just in this card. If it is shown as the
 *    "entity" in this card, the card resolves the members automatically.
 */

const VERSION = "1.4.5";

// ---------- Translations ----------
// Texts live in translations/card/<language>.json and are loaded at runtime
// (kept out of translations/<language>.json, which is reserved for the HA config flow).
// The language follows hass.language; English is used when no matching file exists.
const I18N_BASE = "/smart_heating_planer_translations/card";
const SUPPORTED_LANGS = ["en", "de", "cs", "sk", "pl", "fr", "it"];
const DICTS = {}; // language → {key: text}; null = loading failed
const LOADING = {};
let LANG = "en";

function loadLang(lang) {
  if (!(lang in LOADING)) {
    LOADING[lang] = fetch(`${I18N_BASE}/${lang}.json?v=${VERSION}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.statusText))))
      .then((json) => (DICTS[lang] = json))
      .catch(() => (DICTS[lang] = null));
  }
  return LOADING[lang];
}

// Picks the language from hass.language ("de", "cs", "pt-BR" …), loads English + target language
// and calls onReady once both are available
let NOTIFY = new Set();
function setLang(language, onReady) {
  const base = String(language || "en").toLowerCase().split("-")[0];
  const lang = SUPPORTED_LANGS.includes(base) ? base : "en";
  const changed = lang !== LANG;
  LANG = lang;
  if (i18nReady()) return changed && onReady?.();
  if (onReady) NOTIFY.add(onReady);
  Promise.all([loadLang("en"), loadLang(lang)]).then(() => {
    const cbs = NOTIFY;
    NOTIFY = new Set();
    cbs.forEach((cb) => i18nReady() && cb());
  });
}
const i18nReady = () => "en" in DICTS && LANG in DICTS;

function tr(key, params) {
  let s = DICTS[LANG]?.[key] ?? DICTS.en?.[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) s = s.split(`{${k}}`).join(v);
  return s;
}
// Singular/plural variant (key.one / key.few / key.other) depending on the language
function tn(key, n, params) {
  const cat = new Intl.PluralRules(LANG).select(n);
  const k = DICTS[LANG]?.[`${key}.${cat}`] ? `${key}.${cat}` : `${key}.other`;
  return tr(k, { n, ...params });
}
// Server errors arrive as codes ("srv_<name>") and are translated here; anything else is shown as-is
function errText(err) {
  const msg = err?.message || err;
  const key = typeof msg === "string" && msg.startsWith("srv_") ? `err.${msg}` : null;
  return key && (DICTS[LANG]?.[key] || DICTS.en?.[key]) ? tr(key) : tr("err.generic", { msg });
}


const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((key) => ({
  key,
  get short() {
    return tr(`day.${key}.short`);
  },
  get long() {
    return tr(`day.${key}.long`);
  },
}));
// Index like Date.getDay(): 0 = Sunday
const JS_DAY = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WORKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"];
const WEEKEND = ["saturday", "sunday"];
const EDIT_DAY_PRESETS = {
  workdays: { label: "ui.weekdays", days: WORKDAYS },
  weekend: { label: "ui.weekend", days: WEEKEND },
  all: { label: "ui.all", days: DAYS.map(({ key }) => key) },
};

const TEMP_STEP = 0.5;

// Limits per model, as checked by the Zigbee2MQTT converters (model_id from the device registry).
// pad: pad the day string to maxSlots with the last switching point, which is how the device reports it.
const PROFILES = {
  "TRV-ZBT": { maxSlots: 12, min: 5, max: 30, pad: true },
  "TRV-ZBL": { maxSlots: 12, min: 5, max: 30, pad: true },
  "TP-WGZBA": { maxSlots: 12, min: 5, max: 30, pad: true, controls: true },
  TRVZB: { maxSlots: 6, min: 4, max: 35, pad: false },
  "BTH-RA": { maxSlots: 10, min: 5, max: 30, pad: false },
};
// Unbekannte Modelle: vorsichtig, keine Wiederholungen (manche Konverter lehnen doppelte Uhrzeiten ab)
const DEFAULT_PROFILE = { maxSlots: 6, min: 5, max: 30, pad: false };
const SAVED_TIMEOUT_MS = 30000;
const TARGET_DEBOUNCE_MS = 900;
const PROGRAM_TIMEOUT_MS = 30000;
const BOOST_TIMEOUT_MS = 30000;
// Preset to switch back to on exit when the previous one is unknown
const PRESET_FALLBACKS = ["none", "comfort", "home", "eco"];

const HVAC_MODES = ["off", "auto", "heat"];
const HVAC_ICONS = { off: "mdi:power", auto: "mdi:calendar-clock", heat: "mdi:hand-back-right" };
const ACTION_KEYS = ["heating", "idle", "off", "preheating"];

// Bedingungen
const COND_DOMAINS = [
  "binary_sensor", "sensor", "switch", "light", "input_boolean", "input_number",
  "input_select", "select", "person", "device_tracker", "media_player", "sun",
];
const ON_OFF_DOMAINS = ["binary_sensor", "switch", "light", "input_boolean", "fan"];
const ON_OFF_LABELS = {
  presence: ["detected", "not_detected"],
  occupancy: ["detected", "not_detected"],
  motion: ["detected", "not_detected"],
  door: ["open", "closed"],
  window: ["open", "closed"],
  opening: ["open", "closed"],
  garage_door: ["open", "closed"],
  moisture: ["wet", "dry"],
  connectivity: ["connected", "disconnected"],
};
const OPERATOR_LABELS = { eq: "=", ne: "≠", gt: ">", lt: "<" };

const pad = (n) => String(n).padStart(2, "0");
const toHHMM = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const toMinutes = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s || "");
  if (!m) return null;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v < 1440 ? v : null;
};
const clampTemp = (t, p) => Math.min(p.max, Math.max(p.min, Math.round(t / TEMP_STEP) * TEMP_STEP));
const fmtTemp = (t) =>
  t == null || isNaN(t) ? "–" : Number(t).toLocaleString(LANG, { minimumFractionDigits: Number(t) % 1 ? 1 : 0, maximumFractionDigits: 1 });
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Farbe pro Temperatur: kalt blau → warm orange/rot
const tempColor = (t) => {
  const hue = Math.max(10, Math.min(215, 215 - ((t - 15) / 10) * 205));
  return `hsl(${hue}, 70%, 48%)`;
};

/** "00:00/18 07:00/21 22:00/19 22:00/19 …" → [{t, temp}] ohne Wiederholungen. */
function parseSchedule(str) {
  if (typeof str !== "string" || !str.trim()) return null;
  const byTime = new Map();
  for (const part of str.trim().split(/\s+/)) {
    const m = /^(\d{1,2}):(\d{2})\/(\d+(?:\.\d+)?)$/.exec(part);
    if (!m) return null;
    const t = Number(m[1]) * 60 + Number(m[2]);
    if (!byTime.has(t)) byTime.set(t, Number(m[3]));
  }
  const slots = [...byTime].map(([t, temp]) => ({ t, temp })).sort((a, b) => a.t - b.t);
  if (!slots.length) return null;
  // Some thermostats (e.g. Bosch) allow a day without 00:00. The night then continues with
  // the last temperature, and the card shows it as a fixed 00:00 switching point.
  if (slots[0].t !== 0) slots.unshift({ t: 0, temp: slots[slots.length - 1].temp });
  return slots.filter((slot, i) => i === 0 || slot.temp !== slots[i - 1].temp);
}

/** [{t, temp}] → day string, padded to maxSlots when pad is set (as the thermostat reports it itself). */
function serializeSchedule(slots, profile) {
  const parts = [...slots].sort((a, b) => a.t - b.t).map((s) => `${toHHMM(s.t)}/${s.temp}`);
  if (profile.pad) while (parts.length < profile.maxSlots) parts.push(parts[parts.length - 1]);
  return parts.join(" ");
}

const cloneSlots = (slots) => slots.map((s) => ({ ...s }));
const mergeAdjacentSlots = (slots) => slots.filter((slot, i) => i === 0 || slot.temp !== slots[i - 1].temp);

class SmartHeatingPlanerCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._day = null; // null means no timeline is selected
    this._drafts = {}; // day → {slots, saved, savedAt}
    this._copyOpen = false;
    this._copyTargets = new Set();
    this._saving = false;
    this._message = null; // {text, error}
    this._pendingTarget = null; // {value, at}
    this._watchKey = null;
    this._deferredRender = false;
    this._pendingProgram = null; // {group, at}
    this._pendingActiveProgram = null; // {group, at}
    this._pendingBoost = null; // {value, at}
    this._presetBeforeBoost = null;
    this._compact = false;
    this._pointerDown = false;
    this._lastHtml = null;
    this._rules = null; // null = integration provides no conditions (yet)
    this._ruleDraft = null;
    this._condMessage = null;
    this._condBusy = false;
    this._overrideActive = false;
    this._overrideBusy = false;
    this._couplings = null; // null = integration provides no groups (yet)
    this._couplingDraft = null;
    this._couplingMessage = null;
    this._couplingBusy = false;
    this._conditionsOpen = false;
    this._couplingsOpen = false;
    this._plannerOpen = true;
    this._plannerEditing = false;
    this._editingDays = null;
    this._preparedEditSelection = null;
    this.shadowRoot.addEventListener("click", (ev) => this._onClick(ev));
    // Don't re-render while a finger is on the card – otherwise the button is replaced
    // between touch and release and the tap is lost
    this.shadowRoot.addEventListener("pointerdown", () => (this._pointerDown = true));
    const release = () => {
      this._pointerDown = false;
      if (this._deferredRender) setTimeout(() => this._render(), 50);
    };
    this.shadowRoot.addEventListener("pointerup", release);
    this.shadowRoot.addEventListener("pointercancel", release);
    this.shadowRoot.addEventListener("change", (ev) => this._onChange(ev));
    this.shadowRoot.addEventListener("focusout", () => {
      if (this._deferredRender) setTimeout(() => this._render(), 0);
    });
  }

  static getConfigElement() {
    return document.createElement("smart-heating-planer-card-editor");
  }

  static getStubConfig(hass) {
    const climate = Object.keys(hass.states).find((id) => id.startsWith("climate."));
    return { entity: climate || "" };
  }

  setConfig(config) {
    if (!config || !config.entity || !String(config.entity).startsWith("climate.")) {
      throw new Error(tr("err.entity"));
    }
    if (config.entity2 && (!String(config.entity2).startsWith("climate.") || config.entity2 === config.entity)) {
      throw new Error(tr("err.entity2"));
    }
    this._config = { ...config };
    this._watchKey = null;
    if (this._hass) this._render();
  }

  connectedCallback() {
    this._subscribeConditions();
    this._subscribeCouplings();
  }

  disconnectedCallback() {
    this._unsubscribeConditions();
    this._unsubscribeCouplings();
  }

  set hass(hass) {
    this._hass = hass;
    setLang(hass.language, (this._onLang ||= () => {
      this._lastHtml = null;
      if (this._entities) this._render();
    }));
    this._subscribeConditions();
    this._subscribeCouplings();
    if (!this._config) return;
    this._entities = this._findEntities();
    this._expireSavedDrafts();
    const key = this._computeWatchKey();
    if (key === this._watchKey) return;
    this._watchKey = key;
    this._render();
  }

  get hass() {
    return this._hass;
  }

  getCardSize() {
    return 9;
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6 };
  }

  // ---------- Entities ----------

  // Coupled: "with group" (real climate group entity, members via its
  // entity_id attribute) or "without group" (entity2 in the card editor). In both
  // cases the card shows the state of the first member; weekly schedule/boost
  // go to all members, thermostat commands go to controlTargets.
  _findEntities() {
    const hass = this._hass;
    const climate = this._config.entity;
    const groupState = hass.states[climate];
    const isGroup = !!groupState?.attributes?.smart_heating_planer_group;
    const realMembers = isGroup
      ? (groupState.attributes.entity_id || []).slice(0, 2)
      : [climate, ...(this._config.entity2 ? [this._config.entity2] : [])];
    const members = (realMembers.length ? realMembers : [climate]).map((id) => this._resolveMember(id));
    const primary = members[0];
    return {
      climate,
      isGroup,
      coupled: members.length > 1,
      controlTargets: isGroup ? [climate] : members.map((m) => m.climate),
      members,
      days: primary.days,
      activeGroup: primary.activeGroup,
      editGroup: primary.editGroup,
      model: primary.model,
      profile: primary.profile,
      boost: primary.boost,
      boostCountdown: primary.boostCountdown,
    };
  }

  _resolveMember(climate) {
    const hass = this._hass;
    const out = { climate, days: {}, activeGroup: null, editGroup: null, controls: {} };
    const registry = hass.entities || {};
    const deviceId = registry[climate]?.device_id;
    const model = (deviceId && hass.devices?.[deviceId]?.model_id) || null;
    const profile = { ...(PROFILES[model] || DEFAULT_PROFILE) };
    if (climate === this._config.entity && Number(this._config.max_slots) > 0) profile.maxSlots = Number(this._config.max_slots);
    out.model = model;
    out.profile = profile;
    if (deviceId) {
      for (const [id, entry] of Object.entries(registry)) {
        if (entry.device_id !== deviceId) continue;
        const day = /^text\..*weekly_schedule_([a-z]+)$/.exec(id);
        if (day && DAYS.some((d) => d.key === day[1])) out.days[day[1]] = id;
        else if (/^select\..*schedule_active_group$/.test(id)) out.activeGroup = id;
        else if (/^select\..*schedule_group_to_edit$/.test(id)) out.editGroup = id;
        else if (/^switch\..*boost/.test(id)) out.boostSwitch = id;
        else if (/^select\..*temporary_mode_mode$/.test(id)) out.boostSelect = id;
        else if (/^sensor\..*boost.*countdown$/.test(id)) out.boostCountdown = id;
        else if (model === "TP-WGZBA" && /^(number|select|switch|sensor|binary_sensor)\./.test(id)) {
          const suffix = id.slice(id.indexOf(".") + 1).replace(/^.*?_/, "");
          const controls = {
            hysteresis_high: "hysteresis_high",
            hysteresis_low: "hysteresis_low",
            temperature_sensor_select: "temperature_sensor_select",
            frost_protection_temperature: "frost_protection_temperature",
            local_temperature_calibration: "local_temperature_calibration",
            child_lock: "child_lock",
            open_window: "open_window",
            open_window_detected: "open_window_detected",
            external_temperature_input: "external_temperature_input",
            local_temperature: "local_temperature",
            ntc_temperature: "ntc_temperature",
          };
          if (controls[suffix]) out.controls[controls[suffix]] = id;
        }
      }
    }
    // Some HA frontend versions do not expose device.model_id to cards. The
    // TP-WGZBA can still be identified safely by its characteristic controls.
    if (!model && out.controls.hysteresis_high && out.controls.temperature_sensor_select) {
      out.model = "TP-WGZBA";
      Object.assign(profile, PROFILES["TP-WGZBA"]);
    }
    // Fall back to the name if the entity registry returns nothing
    const objectId = climate.split(".")[1];
    if (!out.controls.hysteresis_high || !out.controls.temperature_sensor_select) {
      const controlNames = [
        "hysteresis_high", "hysteresis_low", "temperature_sensor_select", "frost_protection_temperature",
        "local_temperature_calibration", "child_lock", "open_window", "open_window_detected",
        "external_temperature_input", "local_temperature", "ntc_temperature",
      ];
      for (const name of controlNames) {
        const id = Object.keys(hass.states).find((candidate) => candidate.endsWith(`.${objectId}_${name}`));
        if (id) out.controls[name] = id;
      }
    }
    if (!model && out.controls.hysteresis_high && out.controls.temperature_sensor_select) {
      out.model = "TP-WGZBA";
      Object.assign(profile, PROFILES["TP-WGZBA"]);
    }
    for (const d of DAYS) {
      const guess = `text.${objectId}_weekly_schedule_${d.key}`;
      if (!out.days[d.key] && hass.states[guess]) out.days[d.key] = guess;
    }
    if (!out.activeGroup && hass.states[`select.${objectId}_schedule_active_group`])
      out.activeGroup = `select.${objectId}_schedule_active_group`;
    if (!out.editGroup && hass.states[`select.${objectId}_schedule_group_to_edit`])
      out.editGroup = `select.${objectId}_schedule_group_to_edit`;
    if (!out.boostSwitch && hass.states[`switch.${objectId}_boost_heating`]) out.boostSwitch = `switch.${objectId}_boost_heating`;
    if (!out.boostSelect && hass.states[`select.${objectId}_temporary_mode_mode`])
      out.boostSelect = `select.${objectId}_temporary_mode_mode`;
    if (!out.boostCountdown && hass.states[`sensor.${objectId}_boost_heating_countdown`])
      out.boostCountdown = `sensor.${objectId}_boost_heating_countdown`;
    out.boost = this._resolveBoost(out, climate === this._config.entity);
    return out;
  }

  async _setDeviceControl(id, value) {
    if (!id) return;
    const domain = id.split(".")[0];
    try {
      if (domain === "number") await this._call("number", "set_value", { entity_id: id, value: Number(value) });
      else if (domain === "select") await this._call("select", "select_option", { entity_id: id, option: value });
      else if (domain === "switch") await this._call("switch", value ? "turn_on" : "turn_off", { entity_id: id });
    } catch (err) {
      this._showError(err);
    } finally {
      this._deviceDialog?._renderContent();
    }
  }

  _renderTPWGZBA() {
    const m = this._entities.members[0];
    if (m?.model !== "TP-WGZBA") return "";
    const c = m.controls || {};
    const states = this._hass.states;
    const editable = ["temperature_sensor_select", "local_temperature_calibration", "frost_protection_temperature", "hysteresis_low", "hysteresis_high", "open_window", "child_lock"];
    const labels = { hysteresis_high: "ui.tp_hysteresis_high", hysteresis_low: "ui.tp_hysteresis_low", temperature_sensor_select: "ui.tp_temperature_sensor", frost_protection_temperature: "ui.tp_frost_temperature", local_temperature_calibration: "ui.tp_calibration", child_lock: "ui.tp_child_lock", open_window: "ui.tp_open_window" };
    const readonlyLabels = { local_temperature: "ui.tp_local_temperature", external_temperature_input: "ui.tp_remote_temperature", ntc_temperature: "ui.tp_ntc_temperature", open_window_detected: "ui.tp_open_window_detected" };
    const temperatureSourceLabels = { local_temperature: "ui.tp_local_temperature", remote_temperature: "ui.tp_remote_temperature", ntc_temperature: "ui.tp_ntc_temperature", remote_source_offline: "ui.tp_remote_source_offline" };
    const temperatureSourceOptionLabels = { local_temperature: "ui.tp_source_local", remote_temperature: "ui.tp_source_remote", ntc_temperature: "ui.tp_source_ntc", remote_source_offline: "ui.tp_source_remote_unavailable" };
    const rows = editable.filter((key) => c[key] && states[c[key]]).map((key) => {
      const id = c[key], st = states[id], a = st.attributes || {}, domain = id.split(".")[0];
      const label = labels[key] ? tr(labels[key]) : a.friendly_name || key.replaceAll("_", " ");
      const controlLabel = domain === "number" && a.unit_of_measurement ? `${label} (${a.unit_of_measurement})` : label;
      let control;
      if (domain === "number") {
        control = `<input class="field" type="number" min="${a.min ?? ""}" max="${a.max ?? ""}" step="${a.step ?? "any"}" value="${esc(st.state)}" aria-label="${esc(controlLabel)}" data-action="device-number" data-entity="${id}">`;
      }
      else if (domain === "select") control = `<select class="field" aria-label="${esc(controlLabel)}" data-action="device-select" data-entity="${id}">${(a.options || []).map((o) => `<option value="${esc(o)}" ${o === st.state ? "selected" : ""}>${esc(temperatureSourceOptionLabels[o] ? tr(temperatureSourceOptionLabels[o]) : o)}</option>`).join("")}</select>`;
      else control = `<button class="toggle ${st.state === "on" ? "on" : ""}" data-action="device-switch" data-entity="${id}" role="switch" aria-label="${esc(controlLabel)}" aria-checked="${st.state === "on"}"><i></i></button>`;
      return `<div class="device-row"><span>${esc(controlLabel)}</span>${control}</div>`;
    }).join("");
    const source = c.temperature_sensor_select && states[c.temperature_sensor_select]?.state;
    const sourceLabel = source && temperatureSourceLabels[source] ? tr(temperatureSourceLabels[source]) : source;
    const selectedTemperatureLabel = source === "local_temperature"
      ? tr("ui.tp_temperature_local")
      : source === "remote_temperature"
        ? tr("ui.tp_temperature_remote")
        : source === "ntc_temperature"
          ? tr("ui.tp_temperature_ntc")
          : source
            ? tr("ui.tp_temperature_from_source", { source: sourceLabel })
            : tr("ui.tp_selected_temperature");
    const activeState = m.activeGroup && states[m.activeGroup];
    const activeProgram = activeState?.state;
    const climate = states[m.climate]?.attributes || {};
    const selected = Number(climate.current_temperature);
    const local = Number(c.local_temperature && states[c.local_temperature]?.state);
    const remote = Number(c.external_temperature_input && states[c.external_temperature_input]?.state);
    const readonlyKeys = ["open_window_detected"];
    if (!isNaN(selected)) readonlyKeys.unshift("selected_temperature");
    // Avoid showing the same measurement twice. The raw local/remote value is
    // shown only when it differs from the temperature currently used by HVAC.
    if (!isNaN(local) && (isNaN(selected) || Math.abs(local - selected) > 0.05)) readonlyKeys.push("local_temperature");
    if (!isNaN(remote) && (isNaN(selected) || Math.abs(remote - selected) > 0.05)) readonlyKeys.push("external_temperature_input");
    if (c.ntc_temperature && states[c.ntc_temperature] && !["unknown", "unavailable", "not_connected"].includes(states[c.ntc_temperature].state)) readonlyKeys.push("ntc_temperature");
    const readonly = readonlyKeys.filter((key) => key === "selected_temperature" || key === "active_program" || (c[key] && states[c[key]])).map((key) => {
      if (key === "selected_temperature") return `<div class="device-row readonly"><span>${esc(selectedTemperatureLabel)}</span><span>${esc(climate.current_temperature)} °C</span></div>`;
      const st = states[c[key]], a = st.attributes || {};
      if (key === "open_window_detected" && (st.state === "on" || st.state === "off")) {
        const detected = st.state === "on";
        return `<div class="device-row readonly"><span>${esc(tr(readonlyLabels[key]))}</span><span class="reading-status ${detected ? "detected" : "not-detected"}"><ha-icon icon="mdi:${detected ? "window-open" : "check-circle-outline"}"></ha-icon>${esc(tr(detected ? "ui.tp_window_detected" : "ui.tp_window_not_detected"))}</span></div>`;
      }
      return `<div class="device-row readonly"><span>${esc(readonlyLabels[key] ? tr(readonlyLabels[key]) : a.friendly_name || key.replaceAll("_", " "))}</span><span>${esc(st.state)}${a.unit_of_measurement ? ` ${esc(a.unit_of_measurement)}` : ""}</span></div>`;
    }).join("");
    const activeControl = activeState ? `<label class="device-setting"><span>${esc(tr("ui.tp_active_program"))}</span><select class="field" data-action="active-program-select" aria-label="${esc(tr("ui.tp_active_program"))}">${(activeState.attributes.options || ["1", "2", "3"]).map((o) => `<option value="${esc(o)}" ${o === activeProgram ? "selected" : ""}>${esc(o)}</option>`).join("")}</select></label>` : "";
    const settings = rows || activeControl ? `<section class="device-section"><div class="section-title">${esc(tr("ui.device_settings_short"))}</div><div class="device-controls">${activeControl}${rows}</div></section>` : "";
    const values = readonly ? `<section class="device-section"><div class="section-title">${esc(tr("ui.tp_current_values"))}</div><div class="device-controls">${readonly}</div></section>` : "";
    return settings + values;
  }

  // Boost depends on the thermostat: switch (Moes, Bosch …), select "temporary mode" (Sonoff) or preset "boost"
  _resolveBoost(e, isPrimary) {
    const states = this._hass.states;
    const hasBoostOption = (id) => (states[id]?.attributes?.options || []).includes("boost");
    const forced = isPrimary ? this._config.boost_entity : null;
    if (forced) {
      if (forced.startsWith("select.")) return hasBoostOption(forced) ? { kind: "select", id: forced } : null;
      if (/^(switch|input_boolean)\./.test(forced)) return { kind: "switch", id: forced };
      return null;
    }
    if (e.boostSwitch) return { kind: "switch", id: e.boostSwitch };
    if (e.boostSelect && hasBoostOption(e.boostSelect)) return { kind: "select", id: e.boostSelect };
    if ((states[e.climate]?.attributes?.preset_modes || []).includes("boost")) return { kind: "preset", id: e.climate };
    return null;
  }

  _computeWatchKey() {
    const e = this._entities;
    const memberIds = e.members.flatMap((m) => [m.climate, ...Object.values(m.days), m.activeGroup, m.editGroup, m.boost?.id, m.boostCountdown, ...Object.values(m.controls || {})]);
    const ids = [...new Set([e.climate, ...memberIds].filter(Boolean))];
    return ids.map((id) => this._hass.states[id]?.last_updated ?? "-").join("|") + `|${new Date().getMinutes()}|${LANG}`;
  }

  _deviceSlots(day) {
    const id = this._entities.days[day];
    const state = id && this._hass.states[id];
    return state ? parseSchedule(state.state) : null;
  }

  _slots(day) {
    const draft = this._drafts[day];
    if (draft) return draft.slots;
    return this._deviceSlots(day);
  }

  _isDirty(day) {
    const draft = this._drafts[day];
    if (!draft || draft.saved) return false;
    const device = this._deviceSlots(day);
    return !device || serializeSchedule(draft.slots, this._entities.profile) !== serializeSchedule(device, this._entities.profile);
  }

  _dirtyDays() {
    return DAYS.map((d) => d.key).filter((k) => this._isDirty(k));
  }

  _editableSlots(day) {
    const draft = this._drafts[day];
    if (draft && !draft.saved) return draft.slots;
    const base = this._slots(day);
    if (!base) return null;
    this._drafts[day] = { slots: cloneSlots(base), saved: false };
    return this._drafts[day].slots;
  }

  _editDays() {
    if (!this._plannerEditing || !this._editingDays) return [this._plannerDay()];
    return DAYS.map(({ key }) => key).filter((day) => this._editingDays.has(day));
  }

  _plannerDay() {
    return this._day ?? JS_DAY[new Date().getDay()];
  }

  _matchingScheduleDays(day) {
    const signature = this._scheduleSignature(day);
    if (signature === null) return [day];
    return DAYS.map(({ key }) => key).filter((candidate) => this._scheduleSignature(candidate) === signature);
  }

  _editableSlotsForSelection() {
    const days = this._editDays();
    if (!days.length) return null;
    const key = days.join(",");
    if (key !== this._preparedEditSelection || days.some((day) => !this._drafts[day] || this._drafts[day].saved)) {
      const source = this._slots(this._day ?? days[0]);
      if (!source) return null;
      for (const day of days) this._drafts[day] = { slots: cloneSlots(source), saved: false };
      this._preparedEditSelection = key;
    }
    return this._editableSlots(days[0]);
  }

  _scheduleGroups() {
    const groups = [];
    const matchingGroups = new Map();
    for (const { key } of DAYS) {
      const signature = this._scheduleSignature(key);
      const group = signature === null ? null : matchingGroups.get(signature);
      if (group) {
        group.push(key);
      } else {
        const newGroup = [key];
        groups.push(newGroup);
        if (signature !== null) matchingGroups.set(signature, newGroup);
      }
    }
    return groups;
  }

  _scheduleSignature(day) {
    const slots = this._slots(day);
    return slots ? slots.map((slot) => `${slot.t}/${slot.temp}`).join(" ") : null;
  }

  _dayGroupLabel(days) {
    if (days.length === DAYS.length) return tr("ui.all_days");
    if (days.length === WORKDAYS.length && WORKDAYS.every((day, i) => days[i] === day)) return tr("ui.weekdays");
    if (days.length === WEEKEND.length && WEEKEND.every((day, i) => days[i] === day)) return tr("ui.weekend");
    return days.map((key) => DAYS.find((d) => d.key === key).short).join(", ");
  }

  _expireSavedDrafts() {
    for (const [day, draft] of Object.entries(this._drafts)) {
      const device = this._deviceSlots(day);
      if (draft.saved) {
        if (device && serializeSchedule(device, this._entities.profile) === serializeSchedule(draft.slots, this._entities.profile)) delete this._drafts[day];
        else if (Date.now() - draft.savedAt > SAVED_TIMEOUT_MS) {
          delete this._drafts[day];
          this._message = { text: tr("err.plan_unconfirmed"), warning: true };
        }
      } else if (!this._isDirty(day)) {
        delete this._drafts[day];
      }
    }
  }

  // ---------- Aktionen ----------

  _call(domain, service, data) {
    return this._hass.callService(domain, service, data);
  }

  _currentTarget() {
    const st = this._hass.states[this._config.entity];
    if (this._pendingTarget) {
      const real = st?.attributes?.temperature;
      if (real === this._pendingTarget.value || Date.now() - this._pendingTarget.at > 15000) this._pendingTarget = null;
      else return this._pendingTarget.value;
    }
    return st?.attributes?.temperature;
  }

  _changeTarget(delta) {
    const st = this._hass.states[this._config.entity];
    const step = st.attributes.target_temp_step || TEMP_STEP;
    const min = st.attributes.min_temp ?? this._entities.profile.min;
    const max = st.attributes.max_temp ?? this._entities.profile.max;
    const cur = Number(this._currentTarget() ?? 20);
    const next = Math.min(max, Math.max(min, Math.round((cur + delta * step) / step) * step));
    this._pendingTarget = { value: next, at: Date.now() };
    clearTimeout(this._targetTimer);
    // Collect multiple taps so the battery-powered thermostat receives only one command
    this._targetTimer = setTimeout(() => {
      this._call("climate", "set_temperature", { entity_id: this._entities.controlTargets, temperature: next }).catch((err) =>
        this._showError(err),
      );
    }, TARGET_DEBOUNCE_MS);
    this._render();
  }

  async _setHvacMode(mode) {
    try {
      await this._call("climate", "set_hvac_mode", { entity_id: this._entities.controlTargets, hvac_mode: mode });
    } catch (err) {
      this._showError(err);
    }
  }

  // Show the chosen program immediately until the thermostat has confirmed both selections
  _displayedProgram() {
    const { activeGroup, editGroup } = this._entities;
    const active = this._hass.states[activeGroup]?.state;
    const edit = editGroup && this._hass.states[editGroup]?.state;
    const p = this._pendingProgram;
    if (p) {
      const editOnly = !!(this._entities.profile.controls && editGroup);
      const confirmed = editOnly ? edit === p.group : active === p.group && (!editGroup || edit === p.group);
      if (confirmed || Date.now() - p.at > PROGRAM_TIMEOUT_MS) {
        this._pendingProgram = null;
        if (!confirmed) this._message = { text: tr("err.program_unconfirmed", { group: p.group }), warning: true };
        else this._message = null;
      } else {
        return { group: p.group, pending: true };
      }
    }
    return { group: this._entities.profile.controls && editGroup ? edit : active, pending: false };
  }

  async _selectProgram(group) {
    if (this._displayedProgram().group === group) return;
    if (this._dirtyDays().length && !confirm(tr("confirm.switch_program"))) return;
    this._drafts = {};
    this._preparedEditSelection = null;
    this._pendingProgram = { group, at: Date.now() };
    this._message = null;
    this._render();
    clearTimeout(this._programTimer);
    this._programTimer = setTimeout(() => this._render(), PROGRAM_TIMEOUT_MS + 100);
    const { activeGroup, editGroup } = this._entities;
    try {
      const editOnly = !!(this._entities.profile.controls && editGroup);
      const ids = editOnly ? [editGroup] : [activeGroup, editGroup];
      // TP-WGZBA: select the schedule to edit without activating it.
      // Other models retain the historical behavior and update both selectors.
      await Promise.all(ids.filter(Boolean).map((id) => this._call("select", "select_option", { entity_id: id, option: group })));
    } catch (err) {
      this._pendingProgram = null;
      this._showError(err);
    }
  }

  async _editActiveProgram() {
    const { activeGroup, editGroup } = this._entities;
    const active = this._hass.states[activeGroup]?.state;
    if (!active || !editGroup) return;
    this._drafts = {};
    this._preparedEditSelection = null;
    try {
      await this._call("select", "select_option", { entity_id: editGroup, option: active });
    } catch (err) {
      this._showError(err);
    }
  }

  _displayedActiveProgram() {
    const id = this._entities.activeGroup;
    const real = id && this._hass.states[id]?.state;
    const p = this._pendingActiveProgram;
    if (p) {
      if (real === p.group || Date.now() - p.at > PROGRAM_TIMEOUT_MS) {
        this._pendingActiveProgram = null;
        if (real !== p.group) this._message = { text: tr("err.program_unconfirmed", { group: p.group }), warning: true };
      } else return { group: p.group, pending: true };
    }
    return { group: real, pending: false };
  }

  async _activateProgram(group) {
    const active = this._displayedActiveProgram().group;
    if (active === group || !this._entities.activeGroup) return;
    const at = Date.now();
    const syncSchedule = !!(this._entities.profile.controls && this._entities.editGroup);
    if (syncSchedule && this._dirtyDays().length && !confirm(tr("confirm.switch_program"))) return;
    if (syncSchedule) {
      this._drafts = {};
      this._preparedEditSelection = null;
    }
    this._pendingActiveProgram = { group, at };
    if (syncSchedule) this._pendingProgram = { group, at };
    this._message = null;
    this._render();
    clearTimeout(this._activeProgramTimer);
    this._activeProgramTimer = setTimeout(() => this._render(), PROGRAM_TIMEOUT_MS + 100);
    if (syncSchedule) {
      clearTimeout(this._programTimer);
      this._programTimer = setTimeout(() => this._render(), PROGRAM_TIMEOUT_MS + 100);
    }
    try {
      await this._call("select", "select_option", { entity_id: this._entities.activeGroup, option: group });
      if (syncSchedule) await this._call("select", "select_option", { entity_id: this._entities.editGroup, option: group });
    } catch (err) {
      this._pendingActiveProgram = null;
      if (syncSchedule) this._pendingProgram = null;
      this._showError(err);
    }
  }

  _boostActive() {
    const b = this._entities.boost;
    const st = b && this._hass.states[b.id];
    if (!st) return false;
    if (b.kind === "switch") return st.state === "on";
    if (b.kind === "select") return st.state === "boost";
    return st.attributes?.preset_mode === "boost";
  }

  // Toggle boost immediately until the (often sleeping) thermostat confirms the change
  _displayedBoost() {
    const real = this._boostActive();
    const p = this._pendingBoost;
    if (p) {
      const confirmed = real === p.value;
      if (confirmed || Date.now() - p.at > BOOST_TIMEOUT_MS) {
        this._pendingBoost = null;
        if (!confirmed) this._message = { text: tr("err.boost_unconfirmed"), warning: true };
      } else {
        return { on: p.value, pending: true };
      }
    }
    return { on: real, pending: false };
  }

  async _toggleBoost() {
    const b = this._entities.boost;
    if (!b) return;
    const on = !this._displayedBoost().on;
    this._pendingBoost = { value: on, at: Date.now() };
    this._message = null;
    this._render();
    clearTimeout(this._boostTimer);
    this._boostTimer = setTimeout(() => this._render(), BOOST_TIMEOUT_MS + 100);
    try {
      // Coupled: toggle boost on all members that have their own boost entity
      await Promise.all(this._entities.members.map((m) => this._setMemberBoost(m.boost, on)));
    } catch (err) {
      this._pendingBoost = null;
      this._showError(err);
    }
  }

  async _setMemberBoost(b, on) {
    if (!b) return;
    if (b.kind === "switch") {
      await this._call(b.id.split(".")[0], on ? "turn_on" : "turn_off", { entity_id: b.id });
    } else if (b.kind === "select") {
      const options = this._hass.states[b.id]?.attributes?.options || [];
      const off = options.includes("disabled") ? "disabled" : options.find((o) => o !== "boost");
      await this._call("select", "select_option", { entity_id: b.id, option: on ? "boost" : off });
    } else {
      const a = this._hass.states[b.id]?.attributes || {};
      const presets = a.preset_modes || [];
      if (on && a.preset_mode && a.preset_mode !== "boost") this._presetBeforeBoost = a.preset_mode;
      const back = [this._presetBeforeBoost, ...PRESET_FALLBACKS].find((m) => m && presets.includes(m)) || presets.find((m) => m !== "boost");
      await this._call("climate", "set_preset_mode", { entity_id: b.id, preset_mode: on ? "boost" : back });
    }
  }

  _openPlanner() {
    this._plannerOpen = !this._plannerOpen;
    this._plannerEditing = false;
    this._editingDays = null;
    this._render();
  }

  // ---------- Bedingungen ----------

  _subscribeConditions() {
    if (this._condSub || !this._hass?.connection || !this.isConnected) return;
    this._condSub = this._hass.connection
      .subscribeMessage(
        (msg) => {
          this._rules = msg.rules || [];
          this._overrideActive = !!msg.override_active;
          this._render();
        },
        { type: "smart_heating_planer/conditions/subscribe" },
      )
      .catch(() => {
        // Older integration without conditions: simply omit the section
        this._condSub = null;
        this._rules = null;
        return null;
      });
  }

  _unsubscribeConditions() {
    const sub = this._condSub;
    this._condSub = null;
    sub?.then((unsub) => unsub && unsub()).catch(() => {});
  }

  // ---------- Thermostat groups ("with group") ----------

  _subscribeCouplings() {
    if (this._coupSub || !this._hass?.connection || !this.isConnected) return;
    this._coupSub = this._hass.connection
      .subscribeMessage(
        (msg) => {
          this._couplings = msg.couplings || [];
          this._render();
        },
        { type: "smart_heating_planer/couplings/subscribe" },
      )
      .catch(() => {
        // Older integration without groups: simply omit the section
        this._coupSub = null;
        this._couplings = null;
        return null;
      });
  }

  _unsubscribeCouplings() {
    const sub = this._coupSub;
    this._coupSub = null;
    sub?.then((unsub) => unsub && unsub()).catch(() => {});
  }

  async _saveCoupling() {
    const d = this._couplingDraft;
    if (!d.members[0] || !d.members[1]) {
      this._couplingMessage = { text: tr("err.select_both"), error: true };
      return this._render();
    }
    this._couplingBusy = true;
    this._couplingMessage = null;
    this._render();
    try {
      await this._hass.callWS({ type: "smart_heating_planer/couplings/save", coupling: d });
      this._couplingDraft = null;
    } catch (err) {
      this._couplingMessage = { text: errText(err), error: true };
    }
    this._couplingBusy = false;
    this._render();
  }

  async _deleteCoupling(id) {
    if (!confirm(tr("confirm.delete_group"))) return;
    this._couplingBusy = true;
    this._render();
    try {
      await this._hass.callWS({ type: "smart_heating_planer/couplings/delete", coupling_id: id });
    } catch (err) {
      this._couplingMessage = { text: errText(err), error: true };
    }
    this._couplingBusy = false;
    this._render();
  }

  _onCouplingClick(action, value) {
    switch (action) {
      case "g-add":
        this._couplingDraft = { id: null, name: "", members: [null, null] };
        this._couplingMessage = null;
        break;
      case "g-cancel":
        this._couplingDraft = null;
        this._couplingMessage = null;
        break;
      case "g-save":
        return this._saveCoupling();
      case "g-delete":
        return this._deleteCoupling(value);
      default:
        return;
    }
    this._render();
  }

  _couplingTooltip() {
    const other = this._entities.members.find((m) => m.climate !== this._config.entity);
    if (this._entities.isGroup) return tr("group.tooltip_group", { names: this._entities.members.map((m) => this._entityName(m.climate)).join(" + ") });
    return tr("group.tooltip_coupled", { name: this._entityName(other?.climate) });
  }

  _myRules() {
    return (this._rules || []).filter((r) => r.climate === this._config.entity);
  }

  _ruleTempRange() {
    const a = this._hass.states[this._config.entity]?.attributes || {};
    const p = this._entities.profile;
    return {
      step: a.target_temp_step || TEMP_STEP,
      min: Math.max(p.min, a.min_temp ?? p.min),
      max: Math.min(p.max, a.max_temp ?? p.max),
    };
  }

  // Condition type depending on the entity: on/off, number or text/select
  _condKind(entityId) {
    const st = entityId && this._hass.states[entityId];
    const domain = (entityId || "").split(".")[0];
    if (ON_OFF_DOMAINS.includes(domain)) return "onoff";
    if (domain === "input_number" || domain === "number") return "number";
    if (domain === "sensor" && st && (st.attributes.unit_of_measurement || !isNaN(parseFloat(st.state)))) return "number";
    return "text";
  }

  _condOptions(entityId) {
    const st = entityId && this._hass.states[entityId];
    const domain = (entityId || "").split(".")[0];
    if (st?.attributes?.options?.length) return st.attributes.options;
    if (domain === "person" || domain === "device_tracker") return ["home", "not_home"];
    if (domain === "sun") return ["above_horizon", "below_horizon"];
    if (domain === "media_player") return ["on", "off", "playing", "paused", "idle"];
    return null;
  }

  _stateLabel(entityId, value) {
    const st = this._hass.states[entityId];
    if (this._condKind(entityId) === "onoff") {
      const labels = ON_OFF_LABELS[st?.attributes?.device_class];
      if (value === "on") return tr(labels ? `dc.${labels[0]}` : "state.on");
      if (value === "off") return tr(labels ? `dc.${labels[1]}` : "state.off");
    }
    const named = ["home", "not_home", "above_horizon", "below_horizon", "playing", "paused", "idle"];
    return named.includes(value) ? tr(`state.${value}`) : value;
  }

  _entityName(entityId) {
    return this._hass.states[entityId]?.attributes?.friendly_name || entityId;
  }

  _hasOffMode() {
    return (this._hass.states[this._config.entity]?.attributes?.hvac_modes || []).includes("off");
  }

  _newRuleDraft() {
    const states = this._hass.states;
    const presence = Object.keys(states).find(
      (id) => id.startsWith("binary_sensor.") && ["presence", "occupancy", "motion"].includes(states[id].attributes.device_class),
    );
    const r = this._ruleTempRange();
    const raw = states[this._config.entity]?.attributes?.temperature;
    const cur = raw == null || isNaN(Number(raw)) ? 21 : Number(raw);
    return {
      climate: this._config.entity,
      entity: presence || "",
      operator: "eq",
      value: "on",
      mode: "manual",
      temperature: Math.min(r.max, Math.max(r.min, Math.round(cur / r.step) * r.step)),
      boost: false,
      revert: true,
      enabled: true,
    };
  }

  _setDraftEntity(entityId) {
    const d = this._ruleDraft;
    d.entity = entityId;
    const kind = this._condKind(entityId);
    const st = this._hass.states[entityId];
    if (kind === "onoff") {
      d.operator = "eq";
      d.value = "on";
    } else if (kind === "number") {
      d.operator = "gt";
      d.value = st && !isNaN(parseFloat(st.state)) ? String(Math.round(parseFloat(st.state))) : "0";
    } else {
      d.operator = "eq";
      d.value = this._condOptions(entityId)?.[0] || (st && !["unknown", "unavailable"].includes(st.state) ? st.state : "");
    }
  }

  _ruleSummary(rule) {
    const name = this._entityName(rule.entity);
    const cond =
      this._condKind(rule.entity) === "onoff" && rule.operator === "eq"
        ? this._stateLabel(rule.entity, rule.value)
        : `${OPERATOR_LABELS[rule.operator]} ${this._stateLabel(rule.entity, rule.value)}`;
    const action = rule.mode === "off" ? tr("ui.off") : `${tr("ui.manual_temp", { temp: fmtTemp(rule.temperature) })}${rule.boost ? tr("ui.with_boost") : ""}`;
    return { when: `${name} ${cond}`, then: action, revert: rule.revert };
  }

  async _saveRule(rule) {
    this._condBusy = true;
    this._condMessage = null;
    this._render();
    try {
      await this._hass.callWS({ type: "smart_heating_planer/conditions/save", rule });
      this._ruleDraft = null;
    } catch (err) {
      this._condMessage = { text: errText(err), error: true };
    }
    this._condBusy = false;
    this._render();
  }

  async _setOverride(value) {
    this._overrideBusy = true;
    this._condMessage = null;
    this._render();
    try {
      await this._hass.callWS({ type: "smart_heating_planer/conditions/set_override", override: value });
    } catch (err) {
      this._condMessage = { text: errText(err), error: true };
    }
    this._overrideBusy = false;
    this._render();
  }

  async _deleteRule(id) {
    if (!confirm(tr("confirm.delete_condition"))) return;
    this._condBusy = true;
    this._render();
    try {
      await this._hass.callWS({ type: "smart_heating_planer/conditions/delete", rule_id: id });
      this._ruleDraft = null;
    } catch (err) {
      this._condMessage = { text: errText(err), error: true };
    }
    this._condBusy = false;
    this._render();
  }

  _onCondClick(action, value) {
    const d = this._ruleDraft;
    switch (action) {
      case "c-add":
        this._ruleDraft = this._newRuleDraft();
        this._condMessage = null;
        break;
      case "c-edit": {
        const rule = this._myRules().find((r) => r.id === value);
        if (rule) this._ruleDraft = { ...rule };
        this._condMessage = null;
        break;
      }
      case "c-toggle": {
        const rule = this._myRules().find((r) => r.id === value);
        if (rule) return this._saveRule({ ...rule, enabled: !rule.enabled });
        break;
      }
      case "c-cancel":
        this._ruleDraft = null;
        this._condMessage = null;
        break;
      case "c-override":
        return this._setOverride(!this._overrideActive);
      case "c-delete":
        return d?.id && this._deleteRule(d.id);
      case "c-save":
        if (!d.entity) {
          this._condMessage = { text: tr("err.select_entity"), error: true };
          break;
        }
        if (!String(d.value).trim()) {
          this._condMessage = { text: tr("err.enter_value"), error: true };
          break;
        }
        return this._saveRule(d);
      case "c-value":
        d.value = value;
        break;
      case "c-op":
        d.operator = value;
        break;
      case "c-mode":
        d.mode = value;
        if (value === "off") d.boost = false;
        break;
      case "c-temp": {
        const r = this._ruleTempRange();
        const next = Number(d.temperature) + Number(value) * r.step;
        d.temperature = Math.min(r.max, Math.max(r.min, Math.round(next / r.step) * r.step));
        break;
      }
      case "c-boost":
        d.boost = !d.boost;
        break;
      case "c-revert":
        d.revert = !d.revert;
        break;
      default:
        return;
    }
    this._render();
  }

  _addSlot() {
    const slots = this._editableSlotsForSelection();
    if (!slots || slots.length >= this._entities.profile.maxSlots) return;
    // Insert into the largest gap, rounded to 15 minutes
    let best = null;
    slots.forEach((s, i) => {
      const end = i + 1 < slots.length ? slots[i + 1].t : 1440;
      if (!best || end - s.t > best.len) best = { start: s.t, len: end - s.t, temp: s.temp };
    });
    if (!best || best.len < 30) {
      this._message = { text: tr("err.no_room"), error: true };
      return this._render();
    }
    let t = best.start + Math.round(best.len / 2 / 15) * 15;
    if (t <= best.start) t = best.start + 15;
    for (const day of this._editDays()) {
      this._drafts[day].slots.push({ t, temp: best.temp });
      this._drafts[day].slots.sort((a, b) => a.t - b.t);
    }
    this._message = null;
    this._render();
  }

  _addSlotAfter(index) {
    const slots = this._editableSlotsForSelection();
    if (!slots || slots.length >= this._entities.profile.maxSlots || !slots[index]) return;
    const start = slots[index].t;
    const end = index + 1 < slots.length ? slots[index + 1].t : 1440;
    if (end - start < 30) {
      this._message = { text: tr("err.no_room"), error: true };
      return this._render();
    }
    const t = start + Math.round((end - start) / 2 / 15) * 15;
    for (const day of this._editDays()) {
      this._drafts[day].slots.push({ t, temp: slots[index].temp });
      this._drafts[day].slots.sort((a, b) => a.t - b.t);
    }
    this._message = null;
    this._render();
  }

  _removeSlot(index) {
    const slots = this._editableSlotsForSelection();
    if (!slots || index <= 0 || slots.length <= 1) return;
    for (const day of this._editDays()) this._drafts[day].slots.splice(index, 1);
    this._render();
  }

  _changeSlotTemp(index, delta) {
    const slots = this._editableSlotsForSelection();
    if (!slots || !slots[index]) return;
    for (const day of this._editDays()) {
      const target = this._drafts[day].slots[index];
      target.temp = clampTemp(target.temp + delta * TEMP_STEP, this._entities.profile);
      this._drafts[day].slots = mergeAdjacentSlots(this._drafts[day].slots);
    }
    this._render();
  }

  _changeSlotTime(index, value) {
    const slots = this._editableSlotsForSelection();
    const t = toMinutes(value);
    if (!slots || !slots[index] || index === 0) return;
    if (t == null || t === 0) {
      this._message = { text: tr("err.first_slot"), error: true };
    } else if (slots.some((s, i) => i !== index && s.t === t)) {
      this._message = { text: tr("err.slot_exists", { time: toHHMM(t) }), error: true };
    } else {
      for (const day of this._editDays()) {
        this._drafts[day].slots[index].t = t;
        this._drafts[day].slots.sort((a, b) => a.t - b.t);
      }
      this._message = null;
    }
    this._render();
  }

  _shiftSlotTime(index, delta) {
    const slots = this._editableSlotsForSelection();
    if (!slots || !slots[index]) return;
    this._changeSlotTime(index, toHHMM(slots[index].t + delta * 15));
  }

  _changeSlotTimePart(index, part, value) {
    const slots = this._editableSlotsForSelection();
    if (!slots || !slots[index]) return;
    const current = slots[index].t;
    const hour = part === "hour" ? Number(value) : Math.floor(current / 60);
    const minute = part === "minute" ? Number(value) : current % 60;
    this._changeSlotTime(index, toHHMM(hour * 60 + minute));
  }

  _applyCopy() {
    const sourceDay = this._plannerDay();
    const source = this._slots(sourceDay);
    if (!source) return;
    for (const targetDay of this._copyTargets) {
      if (targetDay === sourceDay) continue;
      this._drafts[targetDay] = { slots: cloneSlots(source), saved: false };
    }
    const n = this._copyTargets.size;
    this._copyOpen = false;
    this._copyTargets = new Set();
    this._message = n ? { text: tn("copied", n) } : null;
    this._render();
  }

  _discard() {
    this._drafts = {};
    this._preparedEditSelection = null;
    this._plannerEditing = false;
    this._editingDays = null;
    this._day = null;
    this._message = null;
    this._render();
  }

  async _save() {
    const days = this._dirtyDays();
    if (!days.length || this._saving) return;
    this._saving = true;
    this._message = null;
    this._render();
    try {
      for (const day of days) {
        const draft = this._drafts[day];
        // Coupled: the same schedule goes to every member, serialized to match each one's profile
        for (const member of this._entities.members) {
          const entity = member.days[day];
          if (!entity) continue;
          await this._call("text", "set_value", { entity_id: entity, value: serializeSchedule(draft.slots, member.profile) });
          // Short pause so the thermostat processes the commands one after another
          await new Promise((r) => setTimeout(r, 300));
        }
        draft.saved = true;
        draft.savedAt = Date.now();
      }
      this._message = { text: tn("saved", days.length) };
    } catch (err) {
      this._showError(err, false);
    }
    this._saving = false;
    this._plannerEditing = false;
    this._editingDays = null;
    this._render();
  }

  _showError(err, render = true) {
    this._message = { text: errText(err), error: true };
    if (render) this._render();
  }

  _moreInfo() {
    this.dispatchEvent(
      new CustomEvent("hass-more-info", { detail: { entityId: this._config.entity }, bubbles: true, composed: true }),
    );
  }

  _openDeviceSettings() {
    if (this._deviceDialog || !this._hass) return;
    const dialog = document.createElement("smart-heating-planer-device-dialog");
    dialog.setup(this, this._hass);
    dialog.addEventListener("shp-device-closed", () => (this._deviceDialog = null));
    this._deviceDialog = dialog;
    document.body.appendChild(dialog);
  }

  _openProgramPicker() {
    if (this._programDialog || !this._hass) return;
    const dialog = document.createElement("smart-heating-planer-program-dialog");
    dialog.setup(this, this._hass);
    dialog.addEventListener("shp-program-closed", () => (this._programDialog = null));
    this._programDialog = dialog;
    document.body.appendChild(dialog);
  }

  // ---------- Events ----------

  _onClick(ev) {
    const el = ev.target.closest("[data-action]");
    if (!el || el.disabled) return;
    const { action, value } = el.dataset;
    const index = Number(el.dataset.index);
    if (action === "device-switch") return this._setDeviceControl(el.dataset.entity, this._hass.states[el.dataset.entity]?.state !== "on");
    if (action.startsWith("c-")) return this._onCondClick(action, value);
    if (action.startsWith("g-")) return this._onCouplingClick(action, value);
    switch (action) {
      case "target-down": return this._changeTarget(-1);
      case "target-up": return this._changeTarget(1);
      case "hvac":
        if (value === "auto" && el.classList.contains("on")) return this._openProgramPicker();
        return this._setHvacMode(value);
      case "program": return this._selectProgram(value);
      case "active-program": return this._activateProgram(value);
      case "active-program-dialog": return this._openProgramPicker();
      case "edit-active": return this._editActiveProgram();
      case "day":
        this._day = value;
        if (this._plannerEditing) this._editingDays = new Set(this._matchingScheduleDays(value));
        this._copyOpen = false;
        return this._render();
      case "view-group":
        if (!this._scheduleGroups().some((group) => group[0] === value && group.includes(this._day))) {
          this._day = value;
          if (this._plannerEditing) {
            this._editingDays = new Set(this._matchingScheduleDays(value));
            this._preparedEditSelection = null;
          }
        }
        this._copyOpen = false;
        return this._render();
      case "toggle-schedule-group":
        if (this._plannerEditing) return;
        if (this._day !== null && this._scheduleGroups().some((group) => group[0] === value && group.includes(this._day))) {
          this._day = null;
        } else {
          this._day = value;
        }
        return this._render();
      case "schedule-grouping":
        if (!this._plannerEditing) return;
        const preset = EDIT_DAY_PRESETS[value];
        if (!preset) return;
        if (value === "all") {
          this._editingDays = new Set(preset.days);
        } else {
          const days = new Set(this._editingDays || [this._day]);
          const removeDays = preset.days.every((day) => days.has(day));
          for (const day of preset.days) removeDays ? days.delete(day) : days.add(day);
          this._editingDays = days;
        }
        this._preparedEditSelection = null;
        this._copyOpen = false;
        return this._render();
      case "toggle-edit-day":
        if (!this._plannerEditing) return;
        this._editingDays ||= new Set([this._day]);
        this._editingDays.has(value) ? this._editingDays.delete(value) : this._editingDays.add(value);
        this._preparedEditSelection = null;
        this._copyOpen = false;
        return this._render();
      case "temp-down": return this._changeSlotTemp(index, -1);
      case "temp-up": return this._changeSlotTemp(index, 1);
      case "remove": return this._removeSlot(index);
      case "add": return this._addSlot();
      case "add-after": return this._addSlotAfter(index);
      case "time-down": return this._shiftSlotTime(index, -1);
      case "time-up": return this._shiftSlotTime(index, 1);
      case "copy-toggle":
        this._copyOpen = !this._copyOpen;
        this._copyTargets = new Set();
        return this._render();
      case "copy-day":
        this._copyTargets.has(value) ? this._copyTargets.delete(value) : this._copyTargets.add(value);
        return this._render();
      case "copy-preset": {
        const set = value === "work" ? WORKDAYS : value === "weekend" ? WEEKEND : DAYS.map((d) => d.key);
        this._copyTargets = new Set(set.filter((d) => d !== this._plannerDay()));
        return this._render();
      }
      case "copy-apply": return this._applyCopy();
      case "discard": return this._discard();
      case "save": return this._save();
      case "more-info": return this._moreInfo();
      case "device-settings": return this._openDeviceSettings();
      case "toggle-conditions": this._conditionsOpen = !this._conditionsOpen; return this._render();
      case "toggle-groups": this._couplingsOpen = !this._couplingsOpen; return this._render();
      case "edit-schedule":
        if (!this._plannerEditing) {
          this._day ??= JS_DAY[new Date().getDay()];
          this._editingDays = new Set(this._matchingScheduleDays(this._day));
        } else {
          if (this._dirtyDays().length) {
            this._message = { text: tr("ui.resolve_changes_before_finish"), warning: true };
            return this._render();
          }
          this._editingDays = null;
        }
        this._message = null;
        this._plannerEditing = !this._plannerEditing;
        this._preparedEditSelection = null;
        return this._render();
      case "toggle-schedule":
        if (this._dirtyDays().length && this._plannerOpen && !confirm(tr("confirm.close_dialog"))) return;
        this._plannerOpen = !this._plannerOpen;
        return this._render();
      case "boost": return this._toggleBoost();
      case "open-planner": return this._openPlanner();
      case "dismiss":
        this._message = null;
        return this._render();
    }
  }

  _onChange(ev) {
    const el = ev.target;
    if (el.dataset.action === "active-program-select") return this._activateProgram(el.value);
    if (el.dataset.action === "device-number" || el.dataset.action === "device-select") {
      return this._setDeviceControl(el.dataset.entity, el.value);
    }
    if (el.dataset.action === "time") this._changeSlotTime(Number(el.dataset.index), el.value);
    else if (el.dataset.action === "time-part") this._changeSlotTimePart(Number(el.dataset.index), el.dataset.part, el.value);
    else if (el.dataset.action === "c-entity" && this._ruleDraft) {
      this._setDraftEntity(el.value);
      this._render();
    } else if (el.dataset.action === "c-input" && this._ruleDraft) {
      this._ruleDraft.value = el.value.trim();
      this._render();
    } else if (el.dataset.action === "g-member1" && this._couplingDraft) {
      this._couplingDraft.members[0] = el.value;
      this._render();
    } else if (el.dataset.action === "g-member2" && this._couplingDraft) {
      this._couplingDraft.members[1] = el.value;
      this._render();
    } else if (el.dataset.action === "g-name" && this._couplingDraft) {
      this._couplingDraft.name = el.value.trim();
    }
  }

  // ---------- Darstellung ----------

  _render() {
    if (!this._hass || !this._config || !i18nReady()) return;
    // Don't re-render while a time is being entered (otherwise the picker closes)
    const active = this.shadowRoot.activeElement;
    if (active && (active.tagName === "INPUT" || active.tagName === "SELECT")) {
      this._deferredRender = true;
      return;
    }
    if (this._pointerDown) {
      this._deferredRender = true;
      return;
    }
    this._deferredRender = false;

    const st = this._hass.states[this._config.entity];
    const html = st
      ? `${STYLE}<ha-card class="${this._compact ? "compact" : ""}">${this._renderThermostat(st)}${
          this._compact ? this._renderMessage() : this._renderPlanner() + this._renderConditions() + this._renderCouplingsSection()
        }</ha-card>`
      : `${STYLE}<ha-card><div class="warn">${esc(tr("ui.entity_missing", { entity: this._config.entity }))}</div></ha-card>`;
    // Don't rebuild an unchanged card (the thermostat often reports several times per second)
    if (html === this._lastHtml) return;
    this._lastHtml = html;
    this.shadowRoot.innerHTML = html;
  }

  _renderThermostat(st) {
    const a = st.attributes;
    const name = this._config.name || a.friendly_name || this._config.entity;
    const action = a.hvac_action;
    const target = this._currentTarget();
    const modes = (a.hvac_modes || []).filter((m) => HVAC_MODES.includes(m));
    const unavailable = st.state === "unavailable" || st.state === "unknown";
    const isOff = st.state === "off";
    const now = this._planNow();
    const activeProgram = this._displayedActiveProgram().group;

    return `
      <div class="head">
        <button class="title" data-action="more-info" title="${tr("ui.details")}">
          <ha-icon icon="mdi:radiator"></ha-icon>
          <span>${esc(name)}</span>
          ${this._entities.coupled ? `<ha-icon class="link-icon" icon="mdi:link-variant" title="${esc(this._couplingTooltip())}"></ha-icon>` : ""}
        </button>
        <div class="head-actions">
          <button class="settings" data-action="device-settings" title="${esc(tr("ui.device_settings"))}" aria-label="${esc(tr("ui.device_settings"))}"><ha-icon icon="mdi:tune-variant"></ha-icon></button>
          <span class="badge ${esc(action || st.state)}">${esc(ACTION_KEYS.includes(action) ? tr(`action.${action}`) : unavailable ? tr("ui.unreachable") : st.state)}</span>
        </div>
      </div>
      <div class="thermo">
        <button class="round" data-action="target-down" ${isOff || unavailable ? "disabled" : ""} aria-label="${tr("ui.colder")}">
          <ha-icon icon="mdi:minus"></ha-icon>
        </button>
        ${this._compact ? `<button class="target tap" data-action="open-planner" aria-label="${tr("ui.open_schedule")}">` : `<div class="target">`}
          <div class="big">${isOff ? tr("ui.off") : `${fmtTemp(target)}<small>°C</small>`}</div>
          <div class="current">${tr("ui.current", { temp: fmtTemp(a.current_temperature) })}${
            this._compact ? ` <ha-icon class="hint-icon" icon="mdi:calendar-week"></ha-icon>` : ""
          }</div>
        ${this._compact ? `</button>` : `</div>`}
        <button class="round" data-action="target-up" ${isOff || unavailable ? "disabled" : ""} aria-label="${tr("ui.warmer")}">
          <ha-icon icon="mdi:plus"></ha-icon>
        </button>
      </div>
      <div class="modes">
        ${modes.map((m) => {
          return `<button class="mode ${st.state === m ? "on" : ""}" data-action="hvac" data-value="${m}"><ha-icon icon="${HVAC_ICONS[m]}"></ha-icon>${tr(`hvac.${m}`)}${m === "auto" && activeProgram ? `<span class="mode-program-number">${esc(activeProgram)}</span>` : ""}</button>`;
        }).join("")}
      </div>
      ${this._renderFoot(st, now)}
    `;
  }

  // Row below the mode buttons: next schedule change, with the boost rocket to its right
  _renderFoot(st, now) {
    const b = this._entities.boost;
    const plan = st.state === "auto" && now ? now : "";
    const activeRule = this._myRules().find((r) => r.active);
    const indicator = activeRule
      ? `<span class="cond-active" title="${esc(tr("ui.condition_active", { when: this._ruleSummary(activeRule).when }))}"><ha-icon icon="mdi:auto-mode"></ha-icon></span>`
      : "<span></span>";
    const activeProgram = this._displayedActiveProgram().group;
    const programButton = activeProgram ? `<div class="program-footer-control"><button class="program-icon ${st.state === "auto" ? "on" : ""}" data-action="open-planner" title="${esc(tr("ui.open_schedule"))}" aria-label="${esc(tr("ui.open_schedule"))}"><ha-icon icon="mdi:calendar-clock"></ha-icon></button></div>` : "<span></span>";
    const footerNav = `<div class="footer-nav-group">${programButton}</div>`;
    if (!b && !activeRule) return plan || activeProgram ? `<div class="foot">${footerNav}<div class="plan-now">${plan}</div><span></span></div>` : "";
    if (!b) return `<div class="foot">${footerNav}<div class="plan-now">${plan}</div>${indicator}</div>`;
    // Only lock if the boost entity itself is gone – the thermostat may still report "unknown"
    const unavailable = this._hass.states[b.id]?.state === "unavailable";
    const shown = this._displayedBoost();
    const cd = shown.on && this._entities.boostCountdown && this._hass.states[this._entities.boostCountdown];
    const left = cd && Number(cd.state) > 0 ? `${cd.state} ${cd.attributes.unit_of_measurement || ""}`.trim() : "";
    return `
      <div class="foot">
        ${footerNav}
        <div class="plan-now">${plan}</div>
        <button class="boost ${shown.on ? "on" : ""} ${shown.pending ? "pending" : ""}" data-action="boost"
          aria-pressed="${shown.on}" title="${shown.on ? tr("ui.boost_stop") : tr("ui.boost_start")}" ${unavailable ? "disabled" : ""}>
          <ha-icon icon="mdi:rocket-launch"></ha-icon>${left ? `<span>${esc(left)}</span>` : ""}
        </button>
      </div>
    `;
  }

  _renderMessage() {
    return this._message
      ? `<div class="msg ${this._message.error ? "error" : this._message.warning ? "warning" : ""}" data-action="dismiss" role="status">${esc(this._message.text)}</div>`
      : "";
  }

  _planNow() {
    const today = JS_DAY[new Date().getDay()];
    const slots = this._deviceSlots(today);
    if (!slots) return "";
    const d = new Date();
    const mins = d.getHours() * 60 + d.getMinutes();
    let i = slots.length - 1;
    while (i > 0 && slots[i].t > mins) i--;
    const next = slots[i + 1];
    if (next) return tr("ui.plan_until_short", { temp: fmtTemp(slots[i].temp), time: toHHMM(next.t), next: fmtTemp(next.temp) });
    return tr("ui.plan_until_midnight_short", { temp: fmtTemp(slots[i].temp) });
  }

  _renderTimelineOverview(scheduleGroups, selectionActive) {
    return `<div class="timeline-overview ${this._plannerEditing ? "editing" : ""} ${selectionActive ? "has-selection" : ""}">${scheduleGroups.map((group) => {
      const label = this._dayGroupLabel(group);
      const groupSlots = this._slots(group[0]);
      const selected = this._day !== null && group.includes(this._day);
      const activeSelection = selectionActive && selected;
      const hasDirtyDay = group.some((day) => this._isDirty(day));
      return `<div class="timeline-group ${selectionActive ? activeSelection ? "selected" : "dimmed" : ""}">
        <button class="timeline-group-toggle ${activeSelection ? "selected" : ""}" data-action="${this._plannerEditing ? "view-group" : "toggle-schedule-group"}" data-value="${group[0]}" ${this._plannerEditing ? `aria-pressed="${activeSelection}"` : `aria-expanded="${activeSelection}"`}>
          ${esc(label)}${hasDirtyDay ? '<i class="dot"></i>' : ""}
        </button>
        ${groupSlots ? this._renderTimeline(groupSlots, group) : `<div class="timeline-unavailable">${esc(tr("ui.day_unknown", { day: label }))}</div>`}
      </div>`;
    }).join("")}</div>`;
  }

  _renderTimelineActions(hasSlots) {
    if (this._plannerEditing) {
      return `<div class="planner-actions timeline-actions-row timeline-edit-actions-row">
        ${this._renderScheduleGrouping()}
        <button class="planner-action-button" data-action="edit-schedule" ${this._saving ? "disabled" : ""}><ha-icon icon="mdi:close"></ha-icon>${esc(tr("ui.close"))}</button>
      </div>`;
    }
    if (!hasSlots) return "";
    return `<div class="planner-actions timeline-actions-row">
      <button class="planner-action-button" data-action="edit-schedule"><ha-icon icon="mdi:pencil"></ha-icon>${esc(tr("ui.edit"))}</button>
    </div>`;
  }

  _renderScheduleGrouping() {
    if (!this._plannerEditing) return "";
    const selectedDays = this._editingDays || new Set([this._day]);
    const grouping = Object.entries(EDIT_DAY_PRESETS).map(([value, preset]) => {
      const selected = preset.days.every((day) => selectedDays.has(day));
      return `<button class="chip ${selected ? "on" : ""}" data-action="schedule-grouping" data-value="${value}" aria-pressed="${selected}">${esc(tr(preset.label))}</button>`;
    }).join("");
    return `<div class="schedule-grouping timeline-edit-presets">${grouping}</div>`;
  }

  _renderScheduleDays(selectedDays) {
    if (!this._plannerEditing && this._day === null) return "";
    const disabled = !this._plannerEditing;
    const today = JS_DAY[new Date().getDay()];
    return `<div class="timeline-edit-days ${disabled ? "readonly" : ""}">${DAYS.map(({ key, short }) => {
      const selected = selectedDays.includes(key);
      return `<button class="day ${selected ? "on" : ""} ${key === today ? "today" : ""}" data-action="toggle-edit-day" data-value="${key}" aria-pressed="${selected}" ${disabled ? "disabled" : ""}>${esc(short)}</button>`;
    }
    ).join("")}</div>`;
  }

  _renderSelectedSchedule(slots, selectedDays, dayLong, selectedLabel) {
    if (!this._plannerEditing) {
      if (this._day === null || !slots) return "";
      return `<div class="timeline-selection-details"><div class="slots">${slots.map((slot, i) => this._renderSlot(slot, i, slots, true)).join("")}</div></div>`;
    }
    if (!slots) return `<div class="warn">${esc(tr("ui.day_unknown", { day: selectedLabel }))}</div>`;
    if (this._day === null) return "";
    const hasSelectedDays = selectedDays.length > 0;
    return `<div class="slots">${slots.map((s, i) => this._renderSlot(s, i, slots, !hasSelectedDays)).join("")}</div>`;
  }

  _renderPlanner() {
    const e = this._entities;
    if (!Object.keys(e.days).length) {
      return `<div class="warn">${esc(tr("ui.no_schedule_entities"))}</div>${this._renderMessage()}`;
    }
    const plannerHeader = `<div class="collapsible-header ${this._plannerOpen ? "open" : ""}">
      <button class="collapsible-trigger" data-action="toggle-schedule" aria-expanded="${this._plannerOpen}">
        <span>${esc(tr("ui.weekly_schedule"))}</span><ha-icon icon="mdi:chevron-down"></ha-icon>
      </button>
    </div>`;
    if (!this._plannerOpen) return "";
    const dirty = this._dirtyDays();
    const scheduleGroups = this._scheduleGroups();
    const plannerDay = this._plannerDay();
    const selectedDays = this._plannerEditing
      ? this._editDays()
      : scheduleGroups.find((group) => group.includes(plannerDay)) || [plannerDay];
    const selectedDay = this._plannerEditing ? plannerDay : selectedDays[0];
    const slots = this._slots(selectedDay);
    const selectedLabel = this._dayGroupLabel(selectedDays);
    const dayLong = DAYS.find((d) => d.key === selectedDay).long;
    const timelineSelectionActive = this._day !== null;
    const timelineOverview = this._renderTimelineOverview(scheduleGroups, timelineSelectionActive);
    const timelineActions = this._renderTimelineActions(Boolean(slots));
    const editingDays = this._renderScheduleDays(selectedDays);
    const selectedSchedule = this._renderSelectedSchedule(slots, selectedDays, dayLong, selectedLabel);

    return `
      ${plannerHeader}
      ${this._renderPrograms()}
      ${timelineOverview}
      ${timelineActions}
      ${editingDays}
      ${selectedSchedule}
      ${this._renderMessage()}
      ${
        this._plannerEditing || dirty.length || this._saving
          ? `<div class="savebar schedule-savebar">
               <button class="ghost" data-action="discard" ${this._saving || !dirty.length ? "disabled" : ""}>${tr("ui.discard")}</button>
               <button class="primary" data-action="save" ${this._saving || !dirty.length ? "disabled" : ""}>
                 ${this._saving ? tr("ui.saving") : dirty.length ? tr("ui.save_days", { days: dirty.map((k) => DAYS.find((d) => d.key === k).short).join(", ") }) : tr("ui.save")}
               </button>
             </div>`
          : `<div class="savebar schedule-savebar schedule-savebar-placeholder" aria-hidden="true"></div>`
      }
      <div class="planner-features"><button class="planner-feature ${this._conditionsOpen ? "on" : ""}" data-action="toggle-conditions" aria-expanded="${this._conditionsOpen}"><ha-icon icon="mdi:playlist-check"></ha-icon>${esc(tr("ui.conditions"))}</button><button class="planner-feature ${this._couplingsOpen ? "on" : ""}" data-action="toggle-groups" aria-expanded="${this._couplingsOpen}"><ha-icon icon="mdi:link-variant"></ha-icon>${esc(tr("ui.groups"))}</button></div>
    `;
  }

  _renderConditions() {
    if (this._rules === null) return "";
    if (!this._conditionsOpen) return "";
    const rules = this._myRules();
    const d = this._ruleDraft;
    const msg = this._condMessage
      ? `<div class="msg ${this._condMessage.error ? "error" : ""}">${esc(this._condMessage.text)}</div>`
      : "";
    const hasOffRules = (this._rules || []).some((r) => r.mode === "off");
    return `
      ${hasOffRules ? this._renderOverride() : ""}
      ${
        rules.length
          ? `<div class="rules">${rules.map((r) => this._renderRule(r)).join("")}</div>`
          : d
            ? ""
            : `<div class="warn">${esc(tr("ui.conditions_hint"))}</div>`
      }
      ${d ? this._renderRuleEditor(d) : `<button class="ghost" data-action="c-add"><ha-icon icon="mdi:plus-circle-outline"></ha-icon>${tr("ui.add_condition")}</button>`}
      ${msg}
    `;
  }

  // Global emergency override for all conditions that switch the heating off (mode="off",
  // e.g. "nobody home → off") – affects all thermostats, not just this one.
  _renderOverride() {
    const on = this._overrideActive;
    return `
      <button class="override ${on ? "on" : ""}" data-action="c-override" ${this._overrideBusy ? "disabled" : ""}>
        <ha-icon icon="${on ? "mdi:shield-off-outline" : "mdi:shield-check-outline"}"></ha-icon>
        <span>${esc(tr(on ? "ui.override_on" : "ui.override_off"))}</span>
      </button>
    `;
  }

  _renderRule(r) {
    const s = this._ruleSummary(r);
    const editing = this._ruleDraft?.id === r.id;
    return `
      <div class="rule ${r.enabled ? "" : "disabled"} ${r.active ? "active" : ""} ${editing ? "editing" : ""}">
        <button class="rule-main" data-action="c-edit" data-value="${esc(r.id)}" aria-label="${tr("ui.edit")}">
          <span class="rule-when"><ha-icon icon="${r.active ? "mdi:auto-mode" : "mdi:help-rhombus-outline"}"></ha-icon>${esc(tr("ui.when_rule", { when: s.when }))}</span>
          <span class="rule-then">→ ${esc(s.then)}${s.revert ? esc(tr("ui.then_revert")) : ""}${r.active ? ` · <b>${esc(tr("ui.active"))}</b>` : ""}</span>
        </button>
        <button class="toggle ${r.enabled ? "on" : ""}" data-action="c-toggle" data-value="${esc(r.id)}" ${this._condBusy ? "disabled" : ""}
          role="switch" aria-checked="${r.enabled}" aria-label="${r.enabled ? tr("ui.deactivate") : tr("ui.activate")}"><i></i></button>
      </div>
    `;
  }

  _renderRuleEditor(d) {
    const states = this._hass.states;
    const groups = {};
    for (const [id, st] of Object.entries(states)) {
      const domain = id.split(".")[0];
      if (!COND_DOMAINS.includes(domain) || id === this._config.entity) continue;
      (groups[domain] = groups[domain] || []).push({ id, name: st.attributes.friendly_name || id });
    }
    const entityOptions = COND_DOMAINS
      .filter((dom) => groups[dom])
      .map(
        (dom) =>
          `<optgroup label="${esc(tr(`domain.${dom}`))}">${groups[dom]
            .sort((a, b) => a.name.localeCompare(b.name, LANG))
            .map((e) => `<option value="${esc(e.id)}" ${e.id === d.entity ? "selected" : ""}>${esc(e.name)}</option>`)
            .join("")}</optgroup>`,
      )
      .join("");
    const kind = this._condKind(d.entity);
    const cur = d.entity && states[d.entity];
    const options = this._condOptions(d.entity);
    let condHtml = "";
    if (!d.entity) {
      condHtml = "";
    } else if (kind === "onoff") {
      condHtml = `<div class="chips">${["on", "off"]
        .map((v) => `<button class="chip ${d.value === v ? "on" : ""}" data-action="c-value" data-value="${v}">${esc(this._stateLabel(d.entity, v))}</button>`)
        .join("")}</div>`;
    } else {
      const ops = kind === "number" ? ["gt", "lt", "eq", "ne"] : ["eq", "ne"];
      const opChips = ops
        .map((o) => `<button class="chip op ${d.operator === o ? "on" : ""}" data-action="c-op" data-value="${o}">${OPERATOR_LABELS[o]}</button>`)
        .join("");
      const input = options
        ? `<select class="field" data-action="c-input">${(options.includes(d.value) ? options : [d.value, ...options])
            .filter((o) => o !== "")
            .map((o) => `<option value="${esc(o)}" ${o === d.value ? "selected" : ""}>${esc(this._stateLabel(d.entity, o))}</option>`)
            .join("")}</select>`
        : `<input class="field" data-action="c-input" ${kind === "number" ? 'type="text" inputmode="decimal"' : 'type="text"'} value="${esc(d.value)}" aria-label="${tr("ui.value")}">${
            kind === "number" && cur?.attributes?.unit_of_measurement ? `<span class="unit">${esc(cur.attributes.unit_of_measurement)}</span>` : ""
          }`;
      condHtml = `<div class="chips">${opChips}</div><div class="value-row">${input}</div>`;
    }
    const now = cur ? `<div class="hint">${esc(tr("ui.now", { value: this._stateLabel(d.entity, cur.state) + (cur.attributes.unit_of_measurement ? " " + cur.attributes.unit_of_measurement : "") }))}</div>` : "";
    const r = this._ruleTempRange();
    const offOk = this._hasOffMode();
    const boostOk = !!this._entities.boost;
    return `
      <div class="editor">
        <div class="ed-label">${tr("ui.when")}</div>
        <select class="field" data-action="c-entity" aria-label="Entity">
          ${d.entity ? "" : `<option value="" selected disabled>${tr("ui.choose_entity")}</option>`}
          ${entityOptions}
        </select>
        ${condHtml}
        ${now}
        <div class="ed-label">${tr("ui.then")}</div>
        <div class="chips">
          <button class="chip ${d.mode === "manual" ? "on" : ""}" data-action="c-mode" data-value="manual"><ha-icon icon="mdi:hand-back-right"></ha-icon>${tr("ui.manual")}</button>
          ${offOk || d.mode === "off" ? `<button class="chip ${d.mode === "off" ? "on" : ""}" data-action="c-mode" data-value="off"><ha-icon icon="mdi:power"></ha-icon>${tr("ui.off")}</button>` : ""}
        </div>
        ${
          d.mode === "manual"
            ? `<div class="ed-temp">
                 <button class="small" data-action="c-temp" data-value="-1" ${d.temperature <= r.min ? "disabled" : ""} aria-label="${tr("ui.colder")}"><ha-icon icon="mdi:minus"></ha-icon></button>
                 <span class="temp big-temp">${fmtTemp(d.temperature)} °C</span>
                 <button class="small" data-action="c-temp" data-value="1" ${d.temperature >= r.max ? "disabled" : ""} aria-label="${tr("ui.warmer")}"><ha-icon icon="mdi:plus"></ha-icon></button>
               </div>
               ${
                 boostOk
                   ? `<button class="opt" data-action="c-boost" role="switch" aria-checked="${d.boost}">
                        <ha-icon icon="mdi:rocket-launch" class="${d.boost ? "boost-on" : ""}"></ha-icon><span>${tr("ui.boost_start")}</span>
                        <span class="toggle ${d.boost ? "on" : ""}"><i></i></span></button>`
                   : ""
               }`
            : ""
        }
        <button class="opt" data-action="c-revert" role="switch" aria-checked="${d.revert}">
          <ha-icon icon="mdi:backup-restore"></ha-icon><span>${tr("ui.revert")}</span>
          <span class="toggle ${d.revert ? "on" : ""}"><i></i></span></button>
        <div class="savebar static">
          ${d.id ? `<button class="ghost del-btn" data-action="c-delete" ${this._condBusy ? "disabled" : ""} aria-label="${tr("ui.delete")}"><ha-icon icon="mdi:delete-outline"></ha-icon></button>` : ""}
          <button class="ghost" data-action="c-cancel" ${this._condBusy ? "disabled" : ""}>${tr("ui.cancel")}</button>
          <button class="primary" data-action="c-save" ${this._condBusy ? "disabled" : ""}>${this._condBusy ? tr("ui.saving") : tr("ui.save")}</button>
        </div>
      </div>
    `;
  }

  _renderCouplingsSection() {
    if (this._couplings === null) return "";
    if (!this._couplingsOpen) return "";
    const d = this._couplingDraft;
    const msg = this._couplingMessage
      ? `<div class="msg ${this._couplingMessage.error ? "error" : ""}">${esc(this._couplingMessage.text)}</div>`
      : "";
    return `
      ${
        this._couplings.length
          ? `<div class="rules">${this._couplings.map((c) => this._renderCoupling(c)).join("")}</div>`
          : d
            ? ""
            : `<div class="warn">${esc(tr("ui.groups_hint"))}</div>`
      }
      ${
        d
          ? this._renderCouplingEditor(d)
          : `<button class="ghost" data-action="g-add"><ha-icon icon="mdi:link-variant-plus"></ha-icon>${tr("ui.group")}</button>`
      }
      ${msg}
    `;
  }

  _renderCoupling(c) {
    const [a, b] = c.members;
    return `
      <div class="rule">
        <div class="rule-main">
          <span class="rule-when"><ha-icon icon="mdi:link-variant"></ha-icon>${esc(c.name)}</span>
          <span class="rule-then">${esc(this._entityName(a))} ↔ ${esc(this._entityName(b))}${
            c.entity_id ? ` · ${esc(c.entity_id)}` : ` · ${esc(tr("ui.being_created"))}`
          }</span>
        </div>
        <button class="ghost del-btn" data-action="g-delete" data-value="${esc(c.id)}" ${this._couplingBusy ? "disabled" : ""} aria-label="${tr("ui.delete")}">
          <ha-icon icon="mdi:delete-outline"></ha-icon></button>
      </div>
    `;
  }

  _renderCouplingEditor(d) {
    const options = Object.keys(this._hass.states)
      .filter((id) => id.startsWith("climate.") && !this._hass.states[id].attributes.smart_heating_planer_group)
      .sort((a, b) => this._entityName(a).localeCompare(this._entityName(b), LANG));
    const opt = (selected, otherValue) =>
      options
        .filter((id) => id !== otherValue)
        .map((id) => `<option value="${esc(id)}" ${id === selected ? "selected" : ""}>${esc(this._entityName(id))}</option>`)
        .join("");
    return `
      <div class="editor">
        <div class="ed-label">${tr("ui.name")}</div>
        <input class="field" type="text" data-action="g-name" value="${esc(d.name)}" placeholder="${esc(tr("ui.name_placeholder"))}" aria-label="${tr("ui.name")}">
        <div class="ed-label">${tr("ui.thermostat_n", { n: 1 })}</div>
        <select class="field" data-action="g-member1" aria-label="${tr("ui.thermostat_n", { n: 1 })}">
          ${d.members[0] ? "" : `<option value="" selected disabled>${tr("ui.choose")}</option>`}
          ${opt(d.members[0], d.members[1])}
        </select>
        <div class="ed-label">${tr("ui.thermostat_n", { n: 2 })}</div>
        <select class="field" data-action="g-member2" aria-label="${tr("ui.thermostat_n", { n: 2 })}">
          ${d.members[1] ? "" : `<option value="" selected disabled>${tr("ui.choose")}</option>`}
          ${opt(d.members[1], d.members[0])}
        </select>
        <div class="savebar static">
          <button class="ghost" data-action="g-cancel" ${this._couplingBusy ? "disabled" : ""}>${tr("ui.cancel")}</button>
          <button class="primary" data-action="g-save" ${this._couplingBusy ? "disabled" : ""}>${this._couplingBusy ? tr("ui.saving") : tr("ui.create")}</button>
        </div>
      </div>
    `;
  }

  _renderPrograms() {
    const { activeGroup, editGroup } = this._entities;
    const active = activeGroup && this._hass.states[activeGroup];
    if (!active) return "";
    const options = active.attributes.options || [];
    const edit = editGroup && this._hass.states[editGroup]?.state;
    const shown = this._displayedProgram();
    const activeProgram = this._displayedActiveProgram().group;
    const chips = (action, selected, pending) => options.map((o) =>
      `<button class="chip program-chip ${selected === o ? "on" : ""} ${o === activeProgram ? "active-reference" : ""} ${pending && selected === o ? "pending" : ""}" data-action="${action}" data-value="${esc(o)}" ${selected === o ? "disabled" : ""}>${esc(o)}</button>`,
    ).join("");
    return `
      <div class="programs">
        ${chips("program", shown.group, shown.pending)}
        ${shown.group ? `<button class="activate-program ${shown.group === activeProgram ? "current" : "mismatch"}" data-action="active-program" data-value="${esc(shown.group)}" title="${esc(tr(shown.group === activeProgram ? "ui.current_program" : "ui.activate_program"))}" ${shown.group === activeProgram ? "disabled" : ""}><ha-icon icon="mdi:${shown.group === activeProgram ? "check-circle-outline" : "play-circle-outline"}"></ha-icon><span>${esc(tr(shown.group === activeProgram ? "ui.current_program" : "ui.activate_program"))}</span><b class="activate-program-number">${esc(shown.group)}</b></button>` : ""}
        ${shown.pending ? `<span class="hint">${tr("ui.transferring")}</span>` : ""}
      </div>
    `;
  }

  _renderTimeline(slots, days = [this._plannerDay()]) {
    const isToday = days.includes(JS_DAY[new Date().getDay()]);
    const d = new Date();
    const nowPct = ((d.getHours() * 60 + d.getMinutes()) / 1440) * 100;
    const segs = slots
      .map((s, i) => {
        const end = i + 1 < slots.length ? slots[i + 1].t : 1440;
        const pct = ((end - s.t) / 1440) * 100;
        return `<div class="seg" style="width:${pct}%;background:${tempColor(s.temp)}">${pct > 7 ? fmtTemp(s.temp) + "°" : ""}</div>`;
      })
      .join("");
    return `
      <div class="timeline">
        ${segs}
        ${isToday ? `<div class="now" style="left:${nowPct}%"></div>` : ""}
      </div>
      <div class="ticks"><span>0</span><span>6</span><span>12</span><span>18</span><span>24</span></div>
    `;
  }

  _renderSlot(s, i, slots, readOnly = false) {
    if (readOnly || !this._plannerEditing) {
      const end = i + 1 < slots.length ? toHHMM(slots[i + 1].t) : "24:00";
      return `<div class="slot readonly" style="--slot-temp:${tempColor(s.temp)}"><div class="slot-marker"></div><div class="time"><span class="fixed">${toHHMM(s.t)}</span><span class="until">${esc(tr("ui.until", { time: end }))}</span></div><span class="temp">${fmtTemp(s.temp)}°</span></div>`;
    }
    const end = i + 1 < slots.length ? toHHMM(slots[i + 1].t) : "24:00";
    return `
      <div class="slot" style="--slot-temp:${tempColor(s.temp)}">
        <span class="slot-marker">${slots.length < this._entities.profile.maxSlots ? `<button class="insert-inline" data-action="add-after" data-index="${i}" aria-label="${tr("ui.add_slot")}"><ha-icon icon="mdi:clock-plus-outline"></ha-icon></button>` : ""}</span>
        <div class="time">
          ${
            i === 0
              ? `<span class="fixed">00:00</span>`
              : `<input class="time-input" type="time" step="900" value="${toHHMM(s.t)}" data-action="time" data-index="${i}" aria-label="${tr("ui.time")}">`
          }
          <span class="until">${esc(tr("ui.until", { time: end }))}</span>
        </div>
        <div class="temp-control"><button class="small temp-step" data-action="temp-down" data-index="${i}" ${s.temp <= this._entities.profile.min ? "disabled" : ""} aria-label="${tr("ui.colder")}">
          <ha-icon icon="mdi:minus"></ha-icon></button>
        <span class="temp">${fmtTemp(s.temp)}°</span>
        <button class="small temp-step" data-action="temp-up" data-index="${i}" ${s.temp >= this._entities.profile.max ? "disabled" : ""} aria-label="${tr("ui.warmer")}">
          <ha-icon icon="mdi:plus"></ha-icon></button></div>
        <button class="small del" data-action="remove" data-index="${i}" ${i === 0 ? "disabled" : ""} aria-label="${tr("ui.delete")}">
          <ha-icon icon="mdi:delete-outline"></ha-icon></button>
      </div>
    `;
  }

  _renderCopy() {
    return `
      <div class="copy">
        <div class="copy-presets">
          <button class="chip" data-action="copy-preset" data-value="work">${tr("ui.weekdays")}</button>
          <button class="chip" data-action="copy-preset" data-value="weekend">${tr("ui.weekend")}</button>
          <button class="chip" data-action="copy-preset" data-value="all">${tr("ui.all")}</button>
        </div>
        <div class="days">
          ${DAYS.map((d) =>
            d.key === this._plannerDay()
              ? `<button class="day src" disabled>${d.short}</button>`
              : `<button class="day ${this._copyTargets.has(d.key) ? "on" : ""}" data-action="copy-day" data-value="${d.key}">${d.short}</button>`,
          ).join("")}
        </div>
        <button class="primary wide" data-action="copy-apply" ${this._copyTargets.size ? "" : "disabled"}>${tr("ui.apply")}</button>
      </div>
    `;
  }
}

const STYLE = `<style>
  :host { --shp-radius: 14px; --shp-touch: 48px; }
  ha-card { padding: 16px; display: flex; flex-direction: column; gap: 12px; container-name: shp-card; container-type: inline-size; }
  button { font: inherit; color: inherit; cursor: pointer; border: none; background: none; -webkit-tap-highlight-color: transparent; }
  button:disabled { opacity: .35; cursor: default; }
  button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
  ha-icon { --mdc-icon-size: 22px; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .title { display: flex; align-items: center; gap: 10px; font-size: 1.2rem; font-weight: 500; padding: 4px 0; text-align: left; }
  .title ha-icon { color: var(--state-climate-heat-color, #ff8100); }
  .title .link-icon { --mdc-icon-size: 16px; color: var(--secondary-text-color); margin-left: -4px; }
  .head-actions { display: flex; align-items: center; gap: 6px; }
  .settings { width: 40px; height: 40px; padding: 0; border-radius: 50%; color: var(--secondary-text-color); display: inline-grid; place-items: center; }
  .settings:active { background: var(--secondary-background-color); }
  .settings ha-icon { --mdc-icon-size: 21px; }
  .badge { font-size: .85rem; padding: 4px 12px; border-radius: 999px; background: var(--secondary-background-color); color: var(--secondary-text-color); white-space: nowrap; }
  .badge.heating, .badge.preheating { background: rgba(255,129,0,.18); color: var(--state-climate-heat-color, #ff8100); }
  .thermo { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 4px 0; }
  .round { width: 64px; height: 64px; border-radius: 50%; display: grid; place-items: center; background: var(--secondary-background-color); flex: none; }
  .round ha-icon { --mdc-icon-size: 30px; }
  .round:active:not(:disabled) { transform: scale(.94); }
  .target { text-align: center; flex: 1; }
  .big { font-size: 3.4rem; font-weight: 400; line-height: 1; }
  .big small { font-size: 1.2rem; margin-left: 2px; vertical-align: top; color: var(--secondary-text-color); }
  .current { margin-top: 6px; color: var(--secondary-text-color); }
  .modes { display: grid; grid-template-columns: repeat(auto-fit, minmax(80px, 1fr)); gap: 8px; }
  .mode { min-height: var(--shp-touch); border-radius: var(--shp-radius); background: var(--secondary-background-color); display: flex; align-items: center; justify-content: center; gap: 6px; }
  .mode-program-number { width: 20px; height: 20px; box-sizing: border-box; border: 1px solid currentColor; border-radius: 50%; display: inline-grid; place-items: center; font-size: .7rem; font-weight: 700; line-height: 1; }
  .mode-wrap { position: relative; display: flex; min-width: 0; }
  .mode-wrap .mode { flex: 1; padding-right: 42px; }
  .mode-select { position: absolute; right: 6px; top: 50%; transform: translateY(-50%); width: 32px; height: 32px; border: 0; border-left: 1px solid var(--divider-color); border-radius: 0 10px 10px 0; background: transparent; color: var(--secondary-text-color); font: inherit; color-scheme: light dark; }
  .mode-select.on { color: var(--text-primary-color, #fff); border-left-color: rgba(255,255,255,.35); }
  .mode.on { background: var(--primary-color); color: var(--text-primary-color, #fff); }
  .plan-now { text-align: center; font-size: .9rem; color: var(--secondary-text-color); }
  .foot { display: grid; grid-template-columns: minmax(48px, auto) 1fr minmax(48px, auto); align-items: center; gap: 4px; margin: -4px 0 -6px; }
  .boost { justify-self: end; min-width: 48px; height: 48px; padding: 0 12px; border-radius: 999px; display: flex; align-items: center; justify-content: center; gap: 4px;
    color: var(--shp-boost-off-color, var(--primary-text-color)); font-size: .85rem; font-weight: 500; transition: color .2s, background .2s; }
  .boost ha-icon { --mdc-icon-size: 26px; }
  .boost.on { color: var(--shp-boost-on-color, #ff5a1f); background: rgba(255, 90, 31, .16); }
  .boost.on ha-icon { filter: drop-shadow(0 0 6px rgba(255, 90, 31, .7)); }
  .boost.pending { animation: shp-pulse 1s ease-in-out infinite; }
  .active-program-badge { justify-self: start; min-height: 40px; padding: 0 10px; border-radius: 999px; display: inline-flex; align-items: center; gap: 5px; background: var(--secondary-background-color); color: var(--secondary-text-color); font-weight: 500; }
  .active-program-badge ha-icon { --mdc-icon-size: 19px; }
  .footer-nav-group { justify-self: start; display: inline-flex; align-items: center; gap: 2px; }
  .footer-nav { width: 44px; height: 44px; border-radius: 50%; display: grid; place-items: center; color: var(--secondary-text-color); }
  .footer-nav.on { color: var(--primary-color); background: color-mix(in srgb, var(--primary-color) 12%, transparent); }
  .footer-nav ha-icon { --mdc-icon-size: 23px; }
  .program-footer-control { justify-self: start; display: inline-flex; align-items: center; gap: 4px; }
  .program-icon { position: relative; width: 48px; height: 48px; border-radius: 50%; display: grid; place-items: center; color: var(--primary-text-color); }
  .program-icon:active { background: var(--secondary-background-color); }
  .program-icon.on { color: var(--primary-color); }
  .program-icon ha-icon { --mdc-icon-size: 26px; }
  .programs .planner-edit { margin-left: auto; }
  .activate-program { width: auto; height: 40px; box-sizing: border-box; border: 0; padding: 0 10px 0 12px; border-radius: 999px; color: var(--primary-color); background: color-mix(in srgb, var(--primary-color) 10%, var(--secondary-background-color)); display: inline-flex; align-items: center; justify-content: center; gap: 6px; font: inherit; font-weight: 500; white-space: nowrap; }
  .activate-program span { display: inline-flex; align-items: center; line-height: 1; }
  .activate-program ha-icon { width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center; --mdc-icon-size: 22px; }
  .programs .activate-program { margin-left: auto; }
  .activate-program-number { width: 25px; height: 25px; border-radius: 50%; display: inline-grid; place-items: center; background: var(--primary-color); color: var(--text-primary-color, #fff); font-size: .82rem; }
  .activate-program.current { margin-top: 0; opacity: 1; background: var(--secondary-background-color); color: var(--secondary-text-color); cursor: default; }
  .activate-program.current .activate-program-number { background: var(--secondary-text-color); }
  .activate-program.mismatch { background: rgba(219, 68, 55, .14); color: var(--error-color, #db4437); }
  .activate-program.mismatch .activate-program-number { background: var(--error-color, #db4437); }
  .activate-program:hover { background: color-mix(in srgb, var(--primary-color) 14%, var(--secondary-background-color)); }
  .activate-program ha-icon { --mdc-icon-size: 22px; }
  .programs .chip.active-reference { box-shadow: inset 0 0 0 2px var(--primary-color); }
  .programs .chip.active-reference:not(.on) { color: var(--primary-color); }
  .programs .program-chip { width: 42px; min-width: 42px; height: 42px; min-height: 42px; box-sizing: border-box; padding: 0; border: 2px solid transparent; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; }
  .programs .program-chip:disabled { opacity: 1; }
  .programs .program-chip:not(:disabled) { cursor: pointer; }
  .programs .program-chip:not(:disabled):hover { background: color-mix(in srgb, var(--primary-color) 14%, var(--secondary-background-color)); }
  .programs .program-chip.on { cursor: default; }
  .programs .program-chip.active-reference { border: 2px solid var(--primary-color); }
  .programs .program-chip.on.active-reference { box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--primary-color) 55%, transparent); }
  .boost:active:not(:disabled) { transform: scale(.92); }
  .target.tap { border-radius: var(--shp-radius); padding: 6px 0; }
  .target.tap:active { background: var(--secondary-background-color); }
  .hint-icon { --mdc-icon-size: 16px; vertical-align: -2px; margin-left: 4px; opacity: .8; }
  .section-title { margin-top: 8px; padding-top: 12px; border-top: 1px solid var(--divider-color); font-weight: 500; font-size: 1.05rem; }
  .collapsible-header { margin-top: 8px; border-top: 1px solid var(--divider-color); }
  .collapsible-trigger { width: 100%; min-height: 48px; padding: 8px 4px; display: flex; align-items: center; justify-content: space-between; font-weight: 500; font-size: 1.05rem; text-align: left; }
  .collapsible-trigger ha-icon { color: var(--secondary-text-color); --mdc-icon-size: 22px; transition: transform .18s ease; }
  .collapsible-header.open .collapsible-trigger ha-icon { transform: rotate(180deg); }
  .planner-actions { display: flex; align-items: center; gap: 4px; }
  .timeline-actions-row { justify-content: flex-end; padding: 4px 0; }
  .timeline-edit-actions-row { justify-content: flex-end; flex-wrap: wrap; }
  .timeline-selection-hint { margin: 8px 0; color: var(--secondary-text-color); font-size: .9rem; }
  .planner-action-button { min-height: 40px; display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 0 12px; border: 1px solid var(--divider-color); border-radius: 999px; color: var(--secondary-text-color); background: var(--secondary-background-color); font: inherit; white-space: nowrap; }
  .planner-action-button ha-icon { --mdc-icon-size: 19px; }
  .timeline-edit-presets { flex: 1 1 auto; min-width: 0; gap: 4px; }
  .timeline-edit-days { display: flex; flex-wrap: wrap; gap: 4px; padding: 4px 0; }
  .timeline-edit-days .day { flex: 1 1 32px; min-width: 32px; padding: 0 4px; }
  .timeline-edit-days .day:disabled { cursor: default; opacity: .7; }
  .planner-features { display: flex; gap: 8px; margin: 8px 0; }
  .planner-feature { min-height: 38px; padding: 0 12px; border-radius: 999px; display: inline-flex; align-items: center; gap: 6px; background: var(--secondary-background-color); color: var(--secondary-text-color); font: inherit; }
  .planner-feature.on { background: color-mix(in srgb, var(--primary-color) 14%, var(--secondary-background-color)); color: var(--primary-color); }
  .planner-feature:not(.on):hover, .planner-action-button:hover, .ghost:hover { background: color-mix(in srgb, var(--primary-color) 8%, var(--secondary-background-color)); }
  .planner-feature ha-icon { --mdc-icon-size: 19px; }
  .planner-edit { width: 40px; height: 40px; border-radius: 50%; color: var(--secondary-text-color); }
  .programs { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .programs .label { color: var(--secondary-text-color); margin-right: 4px; }
  .program-select { min-height: 40px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--divider-color); background: var(--secondary-background-color); color: inherit; font: inherit; color-scheme: light dark; }
  .chip { min-height: 40px; min-width: 48px; padding: 0 14px; border-radius: 999px; background: var(--secondary-background-color); }
  .chip.on { background: var(--primary-color); color: var(--text-primary-color, #fff); }
  .chip.pending { animation: shp-pulse 1s ease-in-out infinite; }
  @keyframes shp-pulse { 50% { opacity: .55; } }
  .programs .hint { font-size: 13px; color: var(--secondary-text-color); }
  .schedule-grouping { display: flex; gap: 8px; flex-wrap: wrap; }
  .schedule-grouping .chip:disabled { opacity: 1; cursor: default; }
  .days { display: grid; grid-template-columns: repeat(7, 1fr); gap: 6px; }
  .days.group-days { grid-template-columns: repeat(auto-fit, minmax(90px, 1fr)); }
  .days.six-days { grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 4px; }
  .days.six-days .day { min-width: 0; padding: 0 1px; white-space: nowrap; }
  .days.six-days .day:last-child { font-size: .64rem; }
  .day { position: relative; min-height: var(--shp-touch); border-radius: 12px; background: var(--secondary-background-color); font-weight: 500; }
  .day.today { box-shadow: inset 0 0 0 2px var(--primary-color); }
  .day.on { background: var(--primary-color); color: var(--text-primary-color, #fff); }
  .day.src { opacity: .35; }
  .day .dot { position: absolute; top: 6px; right: 6px; width: 8px; height: 8px; border-radius: 50%; background: var(--warning-color, #ffa600); }
  .timeline-overview { display: flex; flex-direction: column; gap: 12px; }
  .timeline-group { display: grid; grid-template-columns: minmax(0, min(120px, 30%)) minmax(0, 1fr); align-items: center; gap: 0 8px; }
  .timeline-overview.editing .timeline-group, .timeline-overview.has-selection .timeline-group { transition: opacity .15s ease; }
  .timeline-overview.editing .timeline-group.dimmed, .timeline-overview.has-selection .timeline-group.dimmed { opacity: .38; }
  .timeline-group-toggle { position: relative; display: flex; align-items: center; justify-content: center; min-width: 0; min-height: 40px; padding: 4px 8px; border-radius: 10px; background: var(--secondary-background-color); color: inherit; font: inherit; font-weight: 500; text-align: center; overflow-wrap: anywhere; }
  .timeline-group-toggle.selected { background: var(--primary-color); color: var(--text-primary-color, #fff); }
  .timeline-group-toggle .dot { position: absolute; top: 4px; right: 4px; width: 7px; height: 7px; border-radius: 50%; background: var(--warning-color, #ffa600); }
  .timeline-selection-details { min-width: 0; padding-top: 0; }
  .timeline { position: relative; display: flex; height: 34px; border-radius: 10px; overflow: hidden; }
  .timeline-group .timeline { height: 30px; }
  .timeline-group .ticks { grid-column: 2; margin-top: -4px; }
  .timeline-unavailable { grid-column: 2; color: var(--secondary-text-color); font-size: .85rem; }
  @container shp-card (max-width: 360px) {
    .slot { grid-template-columns: 40px minmax(90px, 1fr) 120px 40px; column-gap: 6px; padding: 6px 6px 6px 2px; }
    .slot.readonly { grid-template-columns: 40px minmax(90px, 1fr) 120px 40px; }
    .timeline-group { grid-template-columns: minmax(0, 1fr); gap: 4px 0; }
    .timeline-group-toggle { justify-self: start; width: fit-content; max-width: 100%; }
    .timeline-group .ticks, .timeline-unavailable { grid-column: 1; }
  }
  .seg { display: flex; align-items: center; justify-content: center; color: #fff; font-size: .8rem; font-weight: 500; overflow: hidden; white-space: nowrap; border-right: 1px solid rgba(0,0,0,.25); }
  .seg:last-of-type { border-right: none; }
  .now { position: absolute; top: 0; bottom: 0; width: 3px; margin-left: -1px; background: var(--primary-text-color); box-shadow: 0 0 0 1px var(--card-background-color, #000); }
  .ticks { display: flex; justify-content: space-between; font-size: .75rem; color: var(--secondary-text-color); margin-top: -6px; }
  .slots { display: flex; flex-direction: column; gap: 8px; }
  .slot { display: grid; grid-template-columns: 44px minmax(120px, 1fr) 132px 44px; align-items: center; column-gap: 12px; height: 64px; box-sizing: border-box; padding: 7px 12px 7px 4px; border-left: 6px solid var(--slot-temp); border-radius: var(--shp-radius); background: var(--secondary-background-color); }
  .slot.readonly { grid-template-columns: 44px minmax(120px, 1fr) 132px 44px; }
  .slot-marker { height: 100%; display: flex; align-items: center; justify-content: flex-start; gap: 5px; }
  .time { min-width: 0; height: 50px; display: flex; flex-direction: column; align-items: flex-start; justify-content: center; gap: 3px; }
  .time input, .time .fixed { font: inherit; font-size: 1.15rem; font-weight: 500; color: var(--primary-text-color); background: transparent; border: none; padding: 4px 0; height: 36px; min-height: 36px; box-sizing: border-box; width: 100%; max-width: 120px; line-height: 28px; }
  .time-line { display: flex; align-items: center; gap: 8px; }
  .time-field { display: flex; align-items: center; gap: 5px; width: 142px; min-height: 36px; padding: 0 7px; box-sizing: border-box; border: 1px solid var(--divider-color); border-radius: 9px; background: var(--card-background-color, var(--ha-card-background)); }
  .time-field > ha-icon { flex: none; width: 28px; height: 28px; display: grid; place-items: center; border-radius: 50%; background: #fff; color: var(--secondary-text-color); --mdc-icon-size: 17px; }
  .time-input { width: 120px; max-width: 100%; min-height: 36px; box-sizing: border-box; padding: 4px 0; border: 0; border-radius: 0; background: #fff !important; font: inherit; font-size: 1.15rem; font-weight: 500; font-variant-numeric: tabular-nums; letter-spacing: normal; text-align: left; color: #202124; color-scheme: light; }
  .time-step:hover { background: color-mix(in srgb, var(--primary-color) 24%, transparent); }
  .time input { border-bottom: 1px dashed var(--secondary-text-color); color-scheme: light dark; }
  .until { display: block; padding-bottom: 2px; font-size: .78rem; line-height: 1.2; color: var(--secondary-text-color); }
  .small { width: 44px; height: 44px; border-radius: 50%; display: grid; place-items: center; background: var(--card-background-color, var(--ha-card-background)); flex: none; }
  .small:active:not(:disabled) { transform: scale(.92); }
  .small.del { background: none; color: var(--secondary-text-color); }
  .temp { width: 44px; min-width: 44px; box-sizing: border-box; text-align: center; font-size: 1.15rem; font-weight: 500; font-variant-numeric: tabular-nums; }
  .insert-slot { height: 20px; margin: -4px 0; display: flex; align-items: center; gap: 6px; color: var(--primary-color); }
  .insert-slot span { display: block; height: 1px; flex: 1; background: color-mix(in srgb, var(--primary-color) 35%, var(--divider-color)); }
  .insert-inline { width: 36px; height: 36px; margin-left: 4px; border-radius: 50%; color: var(--primary-color); background: color-mix(in srgb, var(--primary-color) 12%, transparent); display: grid; place-items: center; }
  .insert-inline ha-icon { --mdc-icon-size: 20px; }
  .temp-control { width: 132px; display: grid; grid-template-columns: 44px 44px 44px; align-items: center; justify-self: center; gap: 0; }
  .slot > .temp { justify-self: center; }
  .slot .del { margin-left: 4px; }
  .temp-step { color: var(--secondary-text-color); background: var(--card-background-color, var(--ha-card-background)); }
  .temp-step:hover { color: var(--primary-color); }
  .ghost { flex: 1; min-height: var(--shp-touch); border-radius: var(--shp-radius); border: 1px solid var(--divider-color); display: flex; align-items: center; justify-content: center; gap: 6px; padding: 0 10px; }
  .ghost.on { border-color: var(--primary-color); color: var(--primary-color); }
  .copy { display: flex; flex-direction: column; gap: 10px; padding: 12px; border-radius: var(--shp-radius); border: 1px solid var(--primary-color); }
  .copy-presets { display: flex; gap: 8px; flex-wrap: wrap; }
  .primary { min-height: var(--shp-touch); border-radius: var(--shp-radius); background: var(--primary-color); color: var(--text-primary-color, #fff); font-weight: 500; padding: 0 16px; flex: 2; }
  .wide { width: 100%; }
  .savebar { position: sticky; bottom: 0; display: flex; gap: 8px; padding-top: 4px; background: var(--ha-card-background, var(--card-background-color)); }
  .schedule-savebar > button { flex: 1; min-width: 0; padding: 0 10px; }
  .schedule-savebar > .primary { border: 1px solid transparent; }
  .schedule-savebar-placeholder { min-height: var(--shp-touch); visibility: hidden; }
  .msg { padding: 12px 14px; border: 1px solid color-mix(in srgb, var(--primary-color) 32%, var(--divider-color)); border-radius: 10px; background: color-mix(in srgb, var(--primary-color) 8%, var(--secondary-background-color)); color: var(--primary-text-color); font-size: .92rem; font-weight: 500; line-height: 1.35; cursor: pointer; }
  .msg.warning { border-color: color-mix(in srgb, var(--warning-color, #ffa600) 55%, var(--divider-color)); background: rgba(255,166,0,.14); color: var(--warning-color, #b87500); }
  .msg.error { border-color: color-mix(in srgb, var(--error-color, #db4437) 55%, var(--divider-color)); background: rgba(219,68,55,.15); color: var(--error-color, #db4437); }
  .link { text-decoration: underline; color: inherit; padding: 0 0 0 4px; }
  .warn { color: var(--secondary-text-color); font-size: .9rem; }
  .override { width: 100%; min-height: var(--shp-touch); border-radius: var(--shp-radius); border: 1px solid var(--divider-color); display: flex; align-items: center; justify-content: flex-start; gap: 8px; padding: 0 12px; text-align: left; font-size: .88rem; color: var(--secondary-text-color); }
  .override.on { border-color: var(--warning-color, #ffa600); color: var(--warning-color, #ffa600); background: rgba(255,166,0,.1); }
  .cond-active { justify-self: start; width: 48px; height: 48px; display: grid; place-items: center; color: var(--primary-color); }
  .rules { display: flex; flex-direction: column; gap: 8px; }
  .rule { display: flex; align-items: center; gap: 8px; padding: 6px 8px 6px 4px; border-radius: var(--shp-radius); background: var(--secondary-background-color); }
  .rule.active { box-shadow: inset 0 0 0 2px var(--primary-color); }
  .rule.editing { box-shadow: inset 0 0 0 2px var(--warning-color, #ffa600); }
  .rule.disabled .rule-main { opacity: .45; }
  .rule-main { flex: 1; min-width: 0; min-height: var(--shp-touch); display: flex; flex-direction: column; align-items: flex-start; justify-content: center; gap: 2px; padding: 4px 8px; text-align: left; }
  .rule-when { display: flex; align-items: center; gap: 6px; font-weight: 500; }
  .rule-when ha-icon { --mdc-icon-size: 18px; color: var(--secondary-text-color); flex: none; }
  .rule.active .rule-when ha-icon { color: var(--primary-color); }
  .rule-then { font-size: .85rem; color: var(--secondary-text-color); padding-left: 24px; }
  .toggle { position: relative; width: 52px; height: 32px; flex: none; border-radius: 999px; background: var(--disabled-color, #8a8a8a); transition: background .2s; display: inline-block; }
  .toggle i { position: absolute; top: 4px; left: 4px; width: 24px; height: 24px; border-radius: 50%; background: #fff; transition: transform .2s; }
  .toggle.on { background: var(--primary-color); }
  .toggle.on i { transform: translateX(20px); }
  button.toggle { padding: 0; margin: 8px 0; }
  .editor { display: flex; flex-direction: column; gap: 10px; padding: 12px; border-radius: var(--shp-radius); border: 1px solid var(--primary-color); }
  .device-controls { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: var(--shp-radius); background: var(--secondary-background-color); }
  .device-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 44px; }
  .device-setting { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-bottom: 10px; margin-bottom: 4px; border-bottom: 1px solid var(--divider-color); font-weight: 500; }
  .device-row .field { max-width: 190px; min-height: 40px; }
  .device-row.readonly { color: var(--secondary-text-color); }
  .ed-label { font-weight: 500; color: var(--secondary-text-color); font-size: .85rem; text-transform: uppercase; letter-spacing: .04em; }
  .field { font: inherit; font-size: 1rem; min-height: var(--shp-touch); width: 100%; box-sizing: border-box; padding: 0 12px; border-radius: 12px;
    border: 1px solid var(--divider-color); background: var(--card-background-color, var(--ha-card-background)); color: var(--primary-text-color); color-scheme: light dark; }
  .chips { display: flex; gap: 8px; flex-wrap: wrap; }
  .chips .chip { min-height: var(--shp-touch); display: inline-flex; align-items: center; gap: 6px; padding: 0 18px; }
  .chips .chip.op { min-width: 56px; justify-content: center; font-size: 1.2rem; padding: 0 12px; }
  .value-row { display: flex; align-items: center; gap: 8px; }
  .unit { color: var(--secondary-text-color); white-space: nowrap; }
  .hint { font-size: .8rem; color: var(--secondary-text-color); margin-top: -4px; }
  .ed-temp { display: flex; align-items: center; justify-content: center; gap: 16px; }
  .ed-temp .small { background: var(--secondary-background-color); width: 52px; height: 52px; }
  .big-temp { font-size: 1.6rem; min-width: 96px; }
  .opt { display: flex; align-items: center; gap: 10px; min-height: var(--shp-touch); padding: 4px 4px 4px 8px; border-radius: 12px; text-align: left; }
  .opt:active { background: var(--secondary-background-color); }
  .opt span:not(.toggle) { flex: 1; }
  .opt ha-icon { color: var(--secondary-text-color); }
  .opt ha-icon.boost-on { color: var(--shp-boost-on-color, #ff5a1f); }
  .savebar.static { position: static; background: none; }
  .del-btn { flex: 0 0 var(--shp-touch); color: var(--error-color, #db4437); padding: 0; }
</style>`;

class SmartHeatingPlanerCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = { ...config };
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    setLang(hass?.language, (this._onLang ||= () => {
      if (this._form) this._form.schema = [...this._form.schema];
    }));
    if (this._form) this._form.hass = hass;
  }

  _render() {
    if (!this._form) {
      this._form = document.createElement("ha-form");
      this._form.schema = [
        { name: "entity", required: true, selector: { entity: { domain: "climate" } } },
        { name: "entity2", selector: { entity: { domain: "climate" } } },
        { name: "name", selector: { text: {} } },
        { name: "max_slots", selector: { number: { min: 1, max: 12, mode: "box" } } },
        { name: "boost_entity", selector: { entity: { domain: ["switch", "select", "input_boolean"] } } },
      ];
      this._form.computeLabel = (s) => tr(`editor.${s.name}`);
      this._form.addEventListener("value-changed", (ev) => {
        const config = { ...this._config, ...ev.detail.value };
        if (!config.name) delete config.name;
        if (!config.entity2) delete config.entity2;
        if (!config.max_slots) delete config.max_slots;
        if (!config.boost_entity) delete config.boost_entity;
        this._config = config;
        this.dispatchEvent(new CustomEvent("config-changed", { detail: { config }, bubbles: true, composed: true }));
      });
      this.appendChild(this._form);
    }
    this._form.hass = this._hass;
    this._form.data = this._config;
  }
}

/** Thermostat part only. Tapping the temperature opens the weekly schedule as a dialog. */
class SmartHeatingPlanerCompactCard extends SmartHeatingPlanerCard {
  constructor() {
    super();
    this._compact = true;
    this._dialog = null;
  }

  set hass(hass) {
    if (this._dialog) this._dialog.hass = hass;
    super.hass = hass;
  }

  get hass() {
    return super.hass;
  }

  getCardSize() {
    return 4;
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._dialog?.close(true);
  }

  _openPlanner() {
    if (this._dialog || !this._hass) return;
    const dialog = document.createElement("smart-heating-planer-dialog");
    dialog.setup(this._config, this._hass, this);
    dialog.addEventListener("shp-closed", () => (this._dialog = null));
    this._dialog = dialog;
    // Attached to body so the dialog isn't clipped by dashboard columns
    document.body.appendChild(dialog);
  }
}

/** Fullscreen dialog with the complete card. Close via ✕, tapping outside, Esc or the back button. */
class SmartHeatingPlanerDialog extends HTMLElement {
  setup(config, hass, origin) {
    this._config = config;
    this._hass = hass;
    this._origin = origin;
    setLang(hass.language);
  }

  set hass(hass) {
    this._hass = hass;
    if (this._card) this._card.hass = hass;
  }

  connectedCallback() {
    if (this._card) return;
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `${DIALOG_STYLE}
      <div class="backdrop"></div>
      <div class="panel schedule-dialog" role="dialog" aria-modal="true" aria-label="${tr("ui.weekly_schedule")}">
        <div class="bar"><span>${tr("ui.weekly_schedule")}</span>
          <button class="close" aria-label="${tr("ui.close")}"><ha-icon icon="mdi:close"></ha-icon></button></div>
      </div>`;
    this._card = document.createElement("smart-heating-planer-card");
    this._card.setConfig(this._config);
    this._card.hass = this._hass;
    root.querySelector(".panel").appendChild(this._card);
    root.querySelector(".backdrop").addEventListener("click", () => this.close());
    root.querySelector(".close").addEventListener("click", () => this.close());
    // HA's details dialog can't be opened from the body – pass it on via the originating card
    this.addEventListener("hass-more-info", (ev) => {
      ev.stopPropagation();
      const origin = this._origin;
      const fire = () => origin?.dispatchEvent(new CustomEvent("hass-more-info", { detail: ev.detail, bubbles: true, composed: true }));
      const viaBack = history.state?.shpPlaner;
      if (!this.close()) return;
      if (!viaBack) return fire();
      // Open only after the back step, otherwise HA closes its dialog again right away
      const once = () => {
        clearTimeout(timer);
        fire();
      };
      const timer = setTimeout(() => {
        window.removeEventListener("popstate", once);
        fire();
      }, 500);
      window.addEventListener("popstate", once, { once: true });
    });
    this._onKey = (ev) => ev.key === "Escape" && this.close();
    document.addEventListener("keydown", this._onKey);
    // Back button (Android) closes the dialog instead of leaving the dashboard
    history.pushState({ ...(history.state || {}), shpPlaner: true }, "");
    this._onPop = () => this.close(false, true);
    window.addEventListener("popstate", this._onPop);
  }

  close(force = false, fromPop = false) {
    if (this._closed) return true;
    if (!force && this._card?._dirtyDays().length && !confirm(tr("confirm.close_dialog"))) {
      if (fromPop) history.pushState({ ...(history.state || {}), shpPlaner: true }, "");
      return false;
    }
    this._closed = true;
    document.removeEventListener("keydown", this._onKey);
    window.removeEventListener("popstate", this._onPop);
    if (!fromPop && history.state?.shpPlaner) history.back();
    this.remove();
    this.dispatchEvent(new CustomEvent("shp-closed"));
    return true;
  }
}

class SmartHeatingPlanerDeviceDialog extends HTMLElement {
  setup(card, hass) {
    this._card = card;
    this._hass = hass;
  }

  set hass(hass) {
    this._hass = hass;
    if (this._card) {
      this._card._hass = hass;
      this._card._entities = this._card._findEntities();
      this._renderContent();
    }
  }

  connectedCallback() {
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `${DIALOG_STYLE}<div class="backdrop"></div><div class="panel device-dialog" role="dialog" aria-modal="true" aria-label="${esc(tr("ui.device_settings"))}"><div class="bar"><span>${esc(tr("ui.device_settings"))}</span><button class="close" aria-label="${esc(tr("ui.close"))}"><ha-icon icon="mdi:close"></ha-icon></button></div><div class="content"></div></div>`;
    root.querySelector(".backdrop").addEventListener("click", () => this.close());
    root.querySelector(".close").addEventListener("click", () => this.close());
    root.querySelector(".content").addEventListener("click", (ev) => this._card?._onClick(ev));
    root.querySelector(".content").addEventListener("change", (ev) => this._card?._onChange(ev));
    this._renderContent();
  }

  _renderContent() {
    if (!this.shadowRoot || !this._card) return;
    const member = this._card._entities?.members?.[0];
    const deviceId = member?.climate && this._hass.entities?.[member.climate]?.device_id;
    const device = deviceId && this._hass.devices?.[deviceId];
    const model = member?.model || "—";
    const manufacturer = device?.manufacturer || "—";
    const firmware = Object.values(this._hass.states).find((s) =>
      s.entity_id?.startsWith("update.") &&
      s.attributes?.device_class === "firmware" &&
      (!deviceId || this._hass.entities?.[s.entity_id]?.device_id === deviceId),
    );
    const information = `<section class="device-section"><div class="section-title">${esc(tr("ui.device_information"))}</div><div class="device-summary"><div class="device-meta"><span>${esc(tr("ui.device_manufacturer"))}</span><strong>${esc(manufacturer)}</strong></div><div class="device-meta"><span>${esc(tr("ui.device_model"))}</span><strong>${esc(model)}</strong></div>${firmware ? `<div class="device-meta"><span>${esc(tr("ui.device_firmware"))}</span><strong>${esc(firmware.attributes.installed_version || firmware.state)}</strong></div>` : ""}</div></section>`;
    const settings = this._card._renderTPWGZBA() || `<div class="warn">${esc(tr("ui.device_no_settings"))}</div>`;
    const content = this.shadowRoot.querySelector(".content");
    const previousSwitchStates = new Map(
      [...content.querySelectorAll('[data-action="device-switch"]')].map((el) => [el.dataset.entity, el.getAttribute("aria-checked") === "true"]),
    );
    content.innerHTML = `${information}${settings}`;
    content.querySelectorAll('[data-action="device-switch"]').forEach((toggle) => {
      const previous = previousSwitchStates.get(toggle.dataset.entity);
      const current = toggle.getAttribute("aria-checked") === "true";
      if (previous === undefined || previous === current) return;
      toggle.classList.toggle("on", previous);
      toggle.setAttribute("aria-checked", String(previous));
      toggle.getBoundingClientRect();
      requestAnimationFrame(() => {
        if (!toggle.isConnected) return;
        toggle.classList.toggle("on", current);
        toggle.setAttribute("aria-checked", String(current));
      });
    });
  }

  close() {
    this.remove();
    this.dispatchEvent(new CustomEvent("shp-device-closed"));
  }
}

class SmartHeatingPlanerProgramDialog extends HTMLElement {
  setup(card, hass) { this._card = card; this._hass = hass; }
  connectedCallback() {
    const root = this.attachShadow({ mode: "open" });
    const id = this._card._entities.activeGroup;
    const state = id && this._hass.states[id];
    const active = this._card._displayedActiveProgram().group;
    const options = state?.attributes?.options || ["1", "2", "3"];
    root.innerHTML = `${DIALOG_STYLE}<div class="backdrop"></div><div class="panel program-picker" role="dialog" aria-modal="true"><div class="bar"><span>${esc(tr("ui.program_active"))}</span><button class="close" aria-label="${esc(tr("ui.close"))}"><ha-icon icon="mdi:close"></ha-icon></button></div><div class="picker-content"><div class="picker-title">${esc(tr("ui.choose_active_program"))}</div><div class="picker-options">${options.map((o) => `<button class="program-choice ${active === o ? "selected" : ""}" data-program="${esc(o)}" ${active === o ? "disabled" : ""}>${esc(o)}</button>`).join("")}</div></div></div>`;
    root.querySelector(".backdrop").addEventListener("click", () => this.close());
    root.querySelector(".close").addEventListener("click", () => this.close());
    root.querySelectorAll("[data-program]").forEach((el) => el.addEventListener("click", async () => { await this._card._activateProgram(el.dataset.program); this.close(); }));
  }
  close() { this.remove(); this.dispatchEvent(new CustomEvent("shp-program-closed")); }
}

const DIALOG_STYLE = `<style>
  :host { position: fixed; inset: 0; z-index: 9; display: flex; align-items: center; justify-content: center; }
  .backdrop { position: absolute; inset: 0; background: rgba(0, 0, 0, .55); animation: shp-fade .15s ease-out; }
  .panel { position: relative; width: min(560px, 100%); max-height: 100%; max-height: 100dvh; overflow-y: auto; overscroll-behavior: contain;
    background: var(--ha-card-background, var(--card-background-color, #1c1c1c)); color: var(--primary-text-color);
    border-radius: 16px; box-shadow: 0 8px 32px rgba(0, 0, 0, .5); animation: shp-up .18s ease-out; }
  .schedule-dialog { width: min(960px, calc(100vw - 32px)); flex: none; }
  .device-dialog { width: min(600px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); overflow: hidden; display: flex; flex-direction: column; border-radius: 20px; }
  .bar { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; justify-content: space-between; padding: 6px 6px 0 16px;
    background: inherit; font-weight: 500; font-size: 1.05rem; }
  .device-dialog .bar { position: relative; flex: none; padding: 10px 12px 10px 20px; border-bottom: 1px solid var(--divider-color); font-size: 1.1rem; }
  .close { width: 48px; height: 48px; border-radius: 50%; display: grid; place-items: center; border: none; background: none; color: inherit; cursor: pointer; }
  .close ha-icon { --mdc-icon-size: 26px; }
  .content { padding: 0 16px 16px; }
  .device-dialog .content { display: flex; flex-direction: column; gap: 16px; padding: 20px; overflow-y: auto; }
  .device-section { display: flex; flex-direction: column; gap: 9px; }
  .device-summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; color: var(--secondary-text-color); }
  .device-meta { min-width: 0; padding: 12px 14px; border: 1px solid var(--divider-color); border-radius: 12px; background: var(--secondary-background-color); display: flex; flex-direction: column; gap: 4px; }
  .device-meta span { color: var(--secondary-text-color); font-size: .74rem; font-weight: 600; letter-spacing: .05em; text-transform: uppercase; }
  .device-meta strong { color: var(--primary-text-color); font-size: .98rem; font-weight: 600; overflow-wrap: anywhere; }
  .device-dialog .section-title { margin: 0; padding: 0 2px; border: 0; color: var(--secondary-text-color); font-size: .78rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; }
  .device-controls { display: flex; flex-direction: column; gap: 0; padding: 0; overflow: hidden; border: 1px solid var(--divider-color); border-radius: 14px; background: var(--secondary-background-color); }
  .device-row, .device-setting { box-sizing: border-box; display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 58px; padding: 9px 14px; border-bottom: 1px solid var(--divider-color); font-size: .9rem; }
  .device-row:not(.readonly), .device-setting { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 220px); gap: 12px; }
  .device-row > span:first-child, .device-setting > span { color: var(--primary-text-color); font-weight: 500; }
  .device-controls > :last-child { border-bottom: 0; }
  .device-row .field, .device-setting .field { box-sizing: border-box; width: min(220px, 48%); min-width: 0; min-height: 42px; flex: 0 1 220px; font: inherit; padding: 0 11px; border-radius: 10px; border: 1px solid var(--divider-color); background: var(--card-background-color, var(--ha-card-background)); color: var(--primary-text-color); color-scheme: light dark; }
  .device-row:not(.readonly) .field { width: 100%; min-width: 0; flex: none; }
  .device-setting .field { width: 100%; min-width: 0; flex: none; }
  .device-row .toggle { justify-self: end; }
  .device-row.readonly { color: var(--secondary-text-color); }
  .device-row.readonly > span:last-child { color: var(--primary-text-color); font-weight: 500; text-align: right; }
  .reading-status { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: 999px; font-size: .82rem; font-weight: 600; white-space: nowrap; }
  .reading-status ha-icon { --mdc-icon-size: 17px; }
  .reading-status.not-detected { background: var(--secondary-background-color); color: var(--secondary-text-color); }
  .reading-status.detected { background: color-mix(in srgb, var(--error-color, #db4437) 14%, transparent); color: var(--error-color, #db4437); }
  .device-setting { cursor: pointer; }
  .device-row .toggle { position: relative; width: 46px; height: 26px; flex: none; padding: 0; border: 1px solid var(--divider-color); border-radius: 999px; background: var(--secondary-background-color); transition: background-color .22s cubic-bezier(.4, 0, .2, 1), border-color .22s cubic-bezier(.4, 0, .2, 1); }
  .device-row .toggle i { position: absolute; top: 3px; left: 3px; width: 18px; height: 18px; border-radius: 50%; background: var(--secondary-text-color); box-shadow: 0 1px 3px rgba(0,0,0,.28); transition: transform .22s cubic-bezier(.4, 0, .2, 1), background-color .22s cubic-bezier(.4, 0, .2, 1); }
  .device-row .toggle.on { border-color: var(--primary-color); background: var(--primary-color); }
  .device-row .toggle.on i { background: var(--text-primary-color, #fff); transform: translateX(20px); }
  .device-row .toggle:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
  .device-dialog .warn { padding: 16px; border: 1px solid var(--divider-color); border-radius: 12px; color: var(--secondary-text-color); }
  .picker-options { display: flex; gap: 10px; padding: 16px; }
  .picker-content { padding: 0 16px 18px; }
  .picker-title { color: var(--secondary-text-color); font-size: .9rem; margin-bottom: 12px; }
  .program-choice { width: 52px; height: 52px; padding: 0; border-radius: 50%; border: 1px solid var(--divider-color); background: var(--secondary-background-color); color: var(--primary-text-color); display: inline-flex; align-items: center; justify-content: center; gap: 8px; font: inherit; font-weight: 600; cursor: pointer; }
  .program-choice.selected { background: var(--primary-color); border-color: var(--primary-color); color: var(--text-primary-color, #fff); box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary-color) 28%, transparent); }
  .program-choice.selected { cursor: default; }
  .program-choice:not(:disabled):hover { background: color-mix(in srgb, var(--primary-color) 14%, var(--secondary-background-color)); border-color: var(--primary-color); }
  .program-choice ha-icon { --mdc-icon-size: 19px; }
  @media (max-width: 600px) {
    .panel { width: 100%; height: 100%; max-height: none; border-radius: 0; }
    .device-dialog { width: 100%; max-height: none; }
    .device-dialog .content { padding: 16px; }
  }
  @media (max-width: 420px) {
    .device-row:not(.readonly), .device-setting { grid-template-columns: minmax(0, 1fr); gap: 8px; }
    .device-row:not(.readonly) > span:first-child, .device-setting > span:first-child { grid-column: 1 / -1; }
    .device-row .field, .device-setting .field { width: 100%; max-width: none; flex: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    .device-row .toggle, .device-row .toggle i { transition: none; }
  }
  @keyframes shp-fade { from { opacity: 0; } }
  @keyframes shp-up { from { transform: translateY(24px); opacity: 0; } }
</style>`;

if (!customElements.get("smart-heating-planer-card")) {
  customElements.define("smart-heating-planer-card", SmartHeatingPlanerCard);
  customElements.define("smart-heating-planer-compact-card", SmartHeatingPlanerCompactCard);
  customElements.define("smart-heating-planer-dialog", SmartHeatingPlanerDialog);
  customElements.define("smart-heating-planer-device-dialog", SmartHeatingPlanerDeviceDialog);
  customElements.define("smart-heating-planer-program-dialog", SmartHeatingPlanerProgramDialog);
  customElements.define("smart-heating-planer-card-editor", SmartHeatingPlanerCardEditor);
  // The card picker has no hass yet: use the browser language, create entries only after loading
  window.customCards = window.customCards || [];
  setLang(document.documentElement.lang || navigator.language, () => {
    window.customCards.push({
      type: "smart-heating-planer-card",
      name: "Smart Heating Planer",
      description: tr("card.description"),
      preview: true,
      documentationURL: "https://github.com/thestealth131205/HA-SmartHeatingPlaner",
    });
    window.customCards.push({
      type: "smart-heating-planer-compact-card",
      name: tr("card.compact_name"),
      description: tr("card.compact_description"),
      preview: true,
      documentationURL: "https://github.com/thestealth131205/HA-SmartHeatingPlaner",
    });
  });
  console.info(`%c SMART-HEATING-PLANER %c ${VERSION} `, "background:#ff8100;color:#fff", "background:#333;color:#fff");
}

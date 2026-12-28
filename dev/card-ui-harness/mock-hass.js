(() => {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("/smart_heating_planer_translations/card/")) {
      const file = url.split("/smart_heating_planer_translations/card/")[1].split("?")[0];
      return nativeFetch(`/custom_components/smart_heating_planer/translations/card/${file}`, { ...init, cache:"no-store" });
    }
    return nativeFetch(input, init);
  };

  class HaIcon extends HTMLElement {
    connectedCallback() {
      const icon = (this.getAttribute("icon") || "mdi:help").replace(/^mdi:/, "");
      const root = this.shadowRoot || this.attachShadow({ mode:"open" });
      root.innerHTML = `<style>@import url("https://cdn.jsdelivr.net/npm/@mdi/font@7.4.47/css/materialdesignicons.min.css"); :host { display:inline-flex; align-items:center; justify-content:center; width:var(--mdc-icon-size, 24px); height:var(--mdc-icon-size, 24px); line-height:1; } .mdi { font-size:var(--mdc-icon-size, 24px); line-height:1; }</style><span class="mdi mdi-${icon}" aria-hidden="true"></span>`;
      this.style.display = "inline-flex";
      this.style.alignItems = "center";
      this.style.justifyContent = "center";
      this.style.lineHeight = "1";
    }
  }
  if (!customElements.get("ha-icon")) customElements.define("ha-icon", HaIcon);

  const states = {};
  const add = (entity_id, state, attributes = {}) => { states[entity_id] = { entity_id, state: String(state), attributes, last_updated: new Date().toISOString() }; };
  const scheduleDays = ["monday","tuesday","wednesday","thursday","friday","saturday","sunday"];
  const schedulePresetGroups = {
    "1":[0,0,0,0,0,0,0],
    "2":[0,0,0,0,0,1,1],
    "3":[0,0,0,0,0,1,2],
    "4":[0,0,1,1,2,3,3],
    "5":[0,0,1,2,3,4,4],
    "6":[0,1,2,3,4,5,5],
    "7":[0,1,2,3,4,5,6],
  };
  const scheduleProfiles = [
    "00:00/16 06:00/20 09:00/16 16:00/20 22:00/16",
    "00:00/17 06:30/21 09:30/17 16:30/21 22:30/17",
    "00:00/18 07:00/22 10:00/18 17:00/22 23:00/18",
    "00:00/16 05:30/20 08:30/17 15:30/21 22:30/16",
    "00:00/17 07:30/21 10:30/18 17:30/22 23:00/17",
    "00:00/18 06:15/22 09:15/18 16:15/23 22:15/18",
    "00:00/16 07:15/20 10:15/16 18:15/21 23:15/16",
  ];
  const initialSchedulePreset = "2";
  let schedulePresetRevision = Date.now();
  add("climate.living_heating", "auto", { friendly_name:"Living Heating", hvac_modes:["off","auto","heat"], current_temperature:20.5, temperature:21, min_temp:5, max_temp:30, target_temp_step:.5, hvac_action:"idle" });
  add("climate.bedroom_heating", "auto", { friendly_name:"Bedroom Heating", hvac_modes:["off","auto","heat"], current_temperature:19.5, temperature:20, min_temp:5, max_temp:30, target_temp_step:.5, hvac_action:"idle" });
  add("binary_sensor.someone_home", "on", { friendly_name:"Someone home", device_class:"presence" });
  add("select.living_heating_schedule_active_group", "1", { options:["1","2","3"], friendly_name:"Schedule active group" });
  add("select.living_heating_schedule_group_to_edit", "1", { options:["1","2","3"], friendly_name:"Schedule group to edit" });
  add("select.living_heating_temperature_sensor_select", "local_temperature", { options:["local_temperature","remote_temperature","remote_source_offline"] });
  add("select.living_heating_temporary_mode_mode", "disabled", { options:["disabled","timer","boost"], friendly_name:"Temporary mode mode" });
  add("number.living_heating_hysteresis_high", .2, { min:0, max:2.6, step:.2, unit_of_measurement:"°C" });
  add("number.living_heating_hysteresis_low", -.2, { min:-2.6, max:-.2, step:.2, unit_of_measurement:"°C" });
  add("number.living_heating_frost_protection_temperature", 7, { min:5, max:15, step:.5, unit_of_measurement:"°C" });
  add("number.living_heating_local_temperature_calibration", 0, { min:-10, max:10, step:.2, unit_of_measurement:"°C" });
  add("number.living_heating_external_temperature_input", 20.5, { unit_of_measurement:"°C" });
  add("sensor.living_heating_local_temperature", 20.5, { unit_of_measurement:"°C" });
  add("switch.living_heating_child_lock", "off", {});
  add("switch.living_heating_open_window", "off", {});
  add("binary_sensor.living_heating_open_window_detected", "off", {});
  add("update.living_heating", "4104", { device_class:"firmware", installed_version:"4104" });
  scheduleDays.forEach((day, i) => add(`text.living_heating_weekly_schedule_${day}`, scheduleProfiles[schedulePresetGroups[initialSchedulePreset][i]]));

  const entities = {};
  Object.keys(states).forEach(id => { entities[id] = { device_id:"device-living-heating" }; });
  const savedLanguage = localStorage.getItem("shp-harness-language") || "en";
  let rules = [{ id:"demo-rule", climate:"climate.living_heating", entity:"binary_sensor.someone_home", operator:"eq", value:"on", mode:"manual", temperature:22, boost:false, revert:true, enabled:true, active:false }];
  let couplings = [{ id:"demo-group", name:"Living + Bedroom", members:["climate.living_heating","climate.bedroom_heating"], entity_id:null }];
  const subscriptions = { conditions:[], couplings:[] };
  const notify = (kind) => subscriptions[kind].forEach(cb => cb(kind === "conditions" ? { rules, override_active:false } : { couplings }));
  const hass = {
    language:"en", states, entities,
    devices:{ "device-living-heating":{ model_id:"TP-WGZBA", manufacturer:"SONOFF", name:"Living Heating" } },
    callService(domain, service, data) {
      const ids = Array.isArray(data.entity_id) ? data.entity_id : [data.entity_id];
      ids.forEach(id => { const st = states[id]; if (!st) return; if (service === "select_option") st.state = data.option; else if (service === "set_value") st.state = String(data.value); else if (service === "turn_on") st.state = "on"; else if (service === "turn_off") st.state = "off"; else if (service === "set_temperature") st.attributes.temperature = data.temperature; else if (service === "set_hvac_mode") st.state = data.hvac_mode; st.last_updated = new Date().toISOString(); });
      document.querySelectorAll("smart-heating-planer-card, smart-heating-planer-compact-card").forEach(card => { card.hass = hass; });
      return Promise.resolve();
    },
    callWS(message) {
      if (message.type === "smart_heating_planer/conditions/save") { rules = rules.filter(r => r.id !== message.rule.id).concat({ ...message.rule, id:message.rule.id || `rule-${Date.now()}` }); notify("conditions"); }
      if (message.type === "smart_heating_planer/conditions/delete") { rules = rules.filter(r => r.id !== message.rule_id); notify("conditions"); }
      if (message.type === "smart_heating_planer/conditions/set_override") notify("conditions");
      if (message.type === "smart_heating_planer/couplings/save") { couplings = couplings.filter(c => c.id !== message.coupling.id).concat({ ...message.coupling, id:message.coupling.id || `group-${Date.now()}` }); notify("couplings"); }
      if (message.type === "smart_heating_planer/couplings/delete") { couplings = couplings.filter(c => c.id !== message.coupling_id); notify("couplings"); }
      return Promise.resolve({});
    },
    connection:{
      subscribeMessage: async (callback, message) => {
        if (message?.type === "smart_heating_planer/conditions/subscribe") { subscriptions.conditions.push(callback); callback({ rules, override_active:false }); }
        if (message?.type === "smart_heating_planer/couplings/subscribe") { subscriptions.couplings.push(callback); callback({ couplings }); }
        return () => {};
      },
    },
  };
  const applySchedulePreset = (preset) => {
    const profileIndexes = schedulePresetGroups[preset];
    if (!profileIndexes) throw new Error(`Unknown schedule preset: ${preset}`);
    const lastUpdated = new Date((schedulePresetRevision = Math.max(Date.now(), schedulePresetRevision + 1))).toISOString();
    scheduleDays.forEach((day, i) => {
      const state = states[`text.living_heating_weekly_schedule_${day}`];
      state.state = scheduleProfiles[profileIndexes[i]];
      state.last_updated = lastUpdated;
    });
    document.querySelectorAll("smart-heating-planer-card, smart-heating-planer-compact-card").forEach(card => { card.hass = hass; });
  };
  window.harnessHass = hass;
  window.addEventListener("harness-ready", () => {
    const language = document.querySelector("#language");
    language.value = savedLanguage;
    language.addEventListener("change", () => {
      hass.language = language.value;
      localStorage.setItem("shp-harness-language", hass.language);
      window.location.reload();
    });
  });
  window.addEventListener("harness-ready", () => {
    const schedulePreset = document.querySelector("#schedule-preset");
    schedulePreset.value = initialSchedulePreset;
    schedulePreset.addEventListener("change", () => applySchedulePreset(schedulePreset.value));
  });
  window.addEventListener("harness-ready", () => {
    const full = document.createElement("smart-heating-planer-card"); full.setConfig({ entity:"climate.living_heating" }); full.hass = hass; document.querySelector("#full").append(full);
    const compact = document.createElement("smart-heating-planer-compact-card"); compact.setConfig({ entity:"climate.living_heating" }); compact.hass = hass; document.querySelector("#compact").append(compact);
    if (savedLanguage !== "en") setTimeout(() => { hass.language = savedLanguage; document.querySelectorAll("smart-heating-planer-card, smart-heating-planer-compact-card").forEach(card => { card.hass = hass; }); }, 50);
  });
})();

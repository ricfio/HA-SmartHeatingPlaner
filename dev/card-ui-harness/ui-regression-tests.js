const output = document.createElement("pre");
output.id = "ui-regression-results";
output.setAttribute("role", "status");
output.style.cssText = "white-space:pre-wrap;padding:16px;margin:16px auto;max-width:1180px;background:#fff;border:1px solid #d5d9de;border-radius:8px;font:14px/1.5 monospace";
document.body.append(output);

const results = [];
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
  results.push(`PASS ${message}`);
};
const waitFor = async (condition, message, timeout = 12000) => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeout) throw new Error(`Timed out: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
const pause = (duration = 200) => new Promise((resolve) => setTimeout(resolve, duration));

try {
  const card = document.querySelector("#full smart-heating-planer-card");
  const root = card?.shadowRoot;
  if (!root) throw new Error("Full card was not initialized");

  const groupButtons = () => [...root.querySelectorAll(".timeline-group-toggle")];
  const clickGroup = (index) => {
    const button = groupButtons()[index];
    if (!button) throw new Error(`Timeline ${index + 1} was not rendered`);
    button.click();
  };
  const click = (selector, index = 0) => {
    const element = root.querySelectorAll(selector)[index];
    if (!element) throw new Error(`Could not find ${selector}`);
    element.click();
  };
  const selectedGroups = () => groupButtons().filter((button) => button.classList.contains("selected"));
  const editDayButton = (day) => root.querySelector(`.timeline-edit-days [data-value="${day}"]`);
  const checkSelectedListPlacement = () => {
    const overview = root.querySelector(".timeline-overview");
    const actions = root.querySelector(".timeline-actions-row");
    const editDays = root.querySelector(".timeline-edit-days");
    const list = root.querySelector(".timeline-selection-details") || root.querySelector(".slots");
    if (!overview || !actions || !list) return false;
    if (!editDays) return overview.nextElementSibling === actions && actions.nextElementSibling === list;
    if (editDays.classList.contains("readonly")) {
      return overview.nextElementSibling === actions && actions.nextElementSibling === editDays &&
        editDays.nextElementSibling === list;
    }
    const rowActions = root.querySelector(".row-actions");
    return Boolean(rowActions && overview.nextElementSibling === actions && actions.nextElementSibling === editDays &&
      editDays.nextElementSibling === list && list.nextElementSibling === rowActions);
  };

  await waitFor(() => groupButtons().length >= 2, "timeline groups to render");
  assert(root.querySelectorAll(".timeline-selection-details").length === 0, "view starts without a schedule list");
  assert(root.querySelectorAll(".timeline-actions-row").length === 0, "view starts without the timeline action row");
  assert(root.querySelector(".timeline-selection-hint"), "view explains that a timeline must be selected before editing");

  clickGroup(0);
  assert(selectedGroups().length === 1 && selectedGroups()[0] === groupButtons()[0], "view selects exactly one timeline");
  assert(root.querySelectorAll(".timeline-selection-details").length === 1, "selection shows one schedule list");
  assert(root.querySelectorAll(".timeline-edit-days .day").length === 7 &&
    [...root.querySelectorAll(".timeline-edit-days .day")].every((button) => button.disabled) &&
    ["monday", "tuesday", "wednesday", "thursday", "friday"].every((day) => editDayButton(day).classList.contains("on")) &&
    ["saturday", "sunday"].every((day) => !editDayButton(day).classList.contains("on")),
  "selected timeline shows its days as disabled selectors in view mode");
  assert(root.querySelector(".timeline-actions-row .planner-action-button")?.textContent.trim() &&
    root.querySelector(".timeline-actions-row .planner-action-button ha-icon[icon='mdi:pencil']"),
  "edit action pairs the pencil icon with a descriptive label");
  assert(checkSelectedListPlacement(), "the edit pencil appears between the timeline and selected schedule");
  await pause();
  assert(getComputedStyle(groupButtons()[1].closest(".timeline-group")).opacity === "0.38", "unselected timeline is dimmed");

  clickGroup(1);
  assert(selectedGroups().length === 1 && selectedGroups()[0] === groupButtons()[1], "selecting another timeline moves the selection");
  assert(root.querySelectorAll(".timeline-selection-details").length === 1, "switching timelines keeps a single schedule list");
  assert(["saturday", "sunday"].every((day) => editDayButton(day).classList.contains("on")) &&
    ["monday", "tuesday", "wednesday", "thursday", "friday"].every((day) => !editDayButton(day).classList.contains("on")),
  "read-only day selectors follow the newly selected timeline");
  clickGroup(1);
  assert(selectedGroups().length === 0, "clicking the selected timeline deselects it in view mode");
  assert(root.querySelectorAll(".timeline-selection-details").length === 0, "deselecting hides the schedule list");
  assert(root.querySelectorAll(".timeline-actions-row").length === 0, "deselecting hides the timeline action row");
  assert(root.querySelector(".timeline-selection-hint"), "deselecting restores the timeline-selection hint");
  await pause();
  assert(groupButtons().every((button) => getComputedStyle(button.closest(".timeline-group")).opacity === "1"), "all timelines return to full opacity");

  clickGroup(0);
  click(".timeline-actions-row [data-action='edit-schedule']");
  await waitFor(() => root.querySelector(".schedule-grouping"), "edit mode to start");
  assert(selectedGroups().length === 1 && selectedGroups()[0] === groupButtons()[0], "entering edit preserves the selected timeline");
  assert(root.querySelector(".schedule-savebar"), "edit mode shows the save bar before changes");
  assert(root.querySelector(".schedule-savebar [data-action='discard']").disabled, "discard starts disabled before changes");
  assert(root.querySelector(".schedule-savebar [data-action='save']").disabled, "save starts disabled before changes");
  assert(!root.querySelector(".timeline-actions-row [data-action='discard']") &&
    !root.querySelector(".timeline-actions-row [data-action='save']") &&
    root.querySelector(".timeline-actions-row .planner-action-button")?.textContent.trim(),
  "edit toolbar has one labeled finish action and no duplicate discard/save actions");
  assert(checkSelectedListPlacement(), "finish-editing stays in the same position as the edit action");
  const actionRowGrouping = root.querySelector(".timeline-edit-presets");
  assert(actionRowGrouping?.querySelectorAll("[data-action='schedule-grouping']").length === 3 &&
    !root.querySelector("[data-action='toggle-edit-timelines']") &&
    root.querySelectorAll(".timeline-overview .timeline-group").length === groupButtons().length,
  "edit mode keeps every timeline visible and places grouping presets beside the finish action");
  const dayRow = root.querySelector(".timeline-edit-days");
  const editToolbar = root.querySelector(".timeline-actions-row");
  const slots = root.querySelector(".slots");
  const slotActions = root.querySelector(".row-actions");
  const savebar = root.querySelector(".schedule-savebar");
  assert(editToolbar.previousElementSibling === root.querySelector(".timeline-overview") &&
    editToolbar.nextElementSibling === dayRow &&
    editToolbar.contains(root.querySelector(".planner-action-button")),
  "presets and edit/finish action share the first row above individual days");
  assert(root.querySelectorAll(".timeline-edit-days .day").length === 7 &&
    [...root.querySelectorAll(".timeline-edit-days .day")].every((button) => !button.disabled) &&
    dayRow.nextElementSibling === slots && slots.nextElementSibling === slotActions &&
    actionRowGrouping.parentElement === editToolbar && slotActions.nextElementSibling === savebar,
  "edit rows show grouping presets, individual days, then schedule slots");
  click(".timeline-actions-row .planner-action-button");
  await waitFor(() => !root.querySelector(".schedule-grouping"), "finish-editing action to exit edit mode");
  assert(!root.querySelector(".schedule-savebar") &&
    root.querySelector(".timeline-selection-details .slots .slot.readonly"),
  "finishing edit mode leaves the schedule view intact without saving or discarding");
  click(".timeline-actions-row [data-action='edit-schedule']");
  await waitFor(() => root.querySelector(".schedule-grouping"), "edit mode to restart after finishing");
  assert(!editDayButton("monday").disabled && editDayButton("monday").classList.contains("on") &&
    ["tuesday", "wednesday", "thursday", "friday"].every((day) => editDayButton(day).classList.contains("on")) &&
    ["saturday", "sunday"].every((day) => !editDayButton(day).classList.contains("on")),
  "entering edit selects weekdays with the same schedule, including the active day");
  assert(!root.querySelector("[data-action='schedule-grouping'][data-value='weekend']").disabled &&
    root.querySelector("[data-action='schedule-grouping'][data-value='workdays']").classList.contains("on"),
  "presets remain selectable even when they exclude the active day");
  click("[data-action='schedule-grouping'][data-value='weekend']");
  assert(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
    .every((day) => editDayButton(day).classList.contains("on")) &&
    root.querySelector("[data-action='schedule-grouping'][data-value='workdays']").classList.contains("on") &&
    root.querySelector("[data-action='schedule-grouping'][data-value='weekend']").classList.contains("on") &&
    root.querySelector("[data-action='schedule-grouping'][data-value='all']").classList.contains("on"),
  "workday and weekend presets can both be active and combine to select all days");
  click("[data-action='schedule-grouping'][data-value='weekend']");
  assert(["monday", "tuesday", "wednesday", "thursday", "friday"].every((day) => editDayButton(day).classList.contains("on")) &&
    ["saturday", "sunday"].every((day) => !editDayButton(day).classList.contains("on")),
  "toggling off one preset preserves the other preset's days");

  editDayButton("tuesday").click();
  assert(!editDayButton("tuesday").classList.contains("on"), "individual day buttons toggle a target day off");
  editDayButton("monday").click();
  assert(!editDayButton("monday").disabled && !editDayButton("monday").classList.contains("on"),
    "the active day can be deselected like any other day");
  editDayButton("monday").click();
  editDayButton("tuesday").click();
  assert(editDayButton("tuesday").classList.contains("on"), "individual day buttons toggle a target day on");
  click("[data-action='schedule-grouping'][data-value='all']");
  assert(["tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].every((day) => editDayButton(day).classList.contains("on")),
    "the all-days preset selects every non-active day");
  click("[data-action='schedule-grouping'][data-value='weekend']");
  assert(root.querySelector(".schedule-savebar [data-action='save']").disabled,
    "changing the edit-day selection alone does not dirty schedules");
  for (const day of ["monday", "tuesday", "wednesday", "thursday", "friday"]) {
    if (editDayButton(day).classList.contains("on")) editDayButton(day).click();
  }
  assert(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
    .every((day) => !editDayButton(day).classList.contains("on")) &&
    root.querySelectorAll(".slots .slot.readonly").length === root.querySelectorAll(".slots .slot").length &&
    !root.querySelector(".slots [data-action='temp-up']") &&
    root.querySelector(".row-actions [data-action='add']").disabled,
  "an empty day selection leaves the schedule read-only");
  click("[data-action='schedule-grouping'][data-value='workdays']");

  clickGroup(0);
  assert(selectedGroups().length === 1, "clicking the selected timeline cannot deselect it in edit mode");
  clickGroup(1);
  assert(selectedGroups().length === 1 && selectedGroups()[0] === groupButtons()[1], "edit mode can move selection to another timeline");
  assert(!editDayButton("saturday").disabled && editDayButton("saturday").classList.contains("on") &&
    editDayButton("sunday").classList.contains("on") &&
    !root.querySelector("[data-action='schedule-grouping'][data-value='workdays']").disabled &&
    root.querySelector("[data-action='schedule-grouping'][data-value='weekend']").classList.contains("on"),
  "changing the active timeline selects matching days while keeping other presets available");
  click("[data-action='schedule-grouping'][data-value='workdays']");
  assert(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
    .every((day) => editDayButton(day).classList.contains("on")) &&
    root.querySelector("[data-action='schedule-grouping'][data-value='all']").classList.contains("on"),
  "adding workdays to the selected weekend combines both ranges");
  click("[data-action='schedule-grouping'][data-value='weekend']");
  assert(["monday", "tuesday", "wednesday", "thursday", "friday"].every((day) => editDayButton(day).classList.contains("on")) &&
    ["saturday", "sunday"].every((day) => !editDayButton(day).classList.contains("on")),
  "toggling weekend back off leaves workdays selected even with Saturday active");
  click("[data-action='schedule-grouping'][data-value='workdays']");
  click("[data-action='schedule-grouping'][data-value='weekend']");
  editDayButton("sunday").click();
  click(".slots [data-action='temp-up']");
  const singleDaySaveLabel = root.querySelector(".schedule-savebar [data-action='save']").textContent;
  assert(singleDaySaveLabel.includes("Sat") && !singleDaySaveLabel.includes("Sun"),
    "editing a custom single-day selection changes only that target day");
  const activeSourceTemp = card._slots("saturday")[0].temp;
  click("[data-action='schedule-grouping'][data-value='all']");
  click(".slots [data-action='temp-up']");
  assert(card._drafts.monday.slots[0].temp === activeSourceTemp + 0.5 &&
    card._drafts.saturday.slots[0].temp === activeSourceTemp + 0.5,
  "multi-day edits copy from the active day even when it is not first in the week");
  assert(root.querySelectorAll(".slots").length === 1, "edit mode shows only the selected schedule editor");
  click(".timeline-actions-row .planner-action-button");
  assert(root.querySelector(".schedule-grouping") &&
    root.querySelector(".msg")?.textContent.trim(),
  "finish-editing is blocked until pending changes are saved or discarded");
  click(".schedule-savebar [data-action='discard']");
  await waitFor(() => !root.querySelector(".schedule-grouping"), "edit mode to cancel");
  assert(selectedGroups().length === 0, "canceling edit clears the timeline selection");
  assert(root.querySelectorAll(".timeline-selection-details").length === 0, "canceling edit hides the schedule list");

  clickGroup(0);
  click(".timeline-actions-row [data-action='edit-schedule']");
  await waitFor(() => root.querySelector(".schedule-grouping"), "edit mode to restart");
  click(".slots [data-action='temp-up']");
  assert(!root.querySelector(".schedule-savebar [data-action='discard']").disabled, "discard enables after a change");
  assert(!root.querySelector(".schedule-savebar [data-action='save']").disabled, "save enables after a change");
  click(".schedule-savebar [data-action='save']");
  await waitFor(() => !root.querySelector(".schedule-grouping"), "save to finish");
  assert(selectedGroups().length === 1 && selectedGroups()[0] === groupButtons()[0], "saving preserves the selected timeline");
  assert(root.querySelectorAll(".timeline-selection-details").length === 1, "saving returns to the selected schedule list");

  click(".timeline-actions-row [data-action='edit-schedule']");
  await waitFor(() => root.querySelector(".schedule-grouping"), "edit mode to restart for responsive checks");
  const cardSurface = root.querySelector("ha-card");
  const originalWidth = cardSurface.style.width;
  try {
    cardSurface.style.width = "420px";
    await pause();
    assert(getComputedStyle(root.querySelector(".timeline-group")).gridTemplateColumns.trim().split(/\s+/).length === 2, "wide cards keep labels beside timelines");
    const toolbar = root.querySelector(".timeline-actions-row");
    assert(toolbar.scrollWidth <= toolbar.clientWidth, "wide edit controls fit within the toolbar");
    cardSurface.style.width = "320px";
    await pause();
    const row = root.querySelector(".timeline-group");
    assert(getComputedStyle(row).gridTemplateColumns.trim().split(/\s+/).length === 1, "narrow cards stack labels above timelines");
    assert(row.querySelector(".timeline").getBoundingClientRect().width >= row.getBoundingClientRect().width - 1, "narrow timelines use the full row width");
    assert(root.querySelectorAll(".timeline-edit-presets [data-action='schedule-grouping']").length === 3, "narrow edit controls keep all grouping presets visible");
    assert(toolbar.scrollWidth <= toolbar.clientWidth, "narrow edit controls fit without horizontal overflow");
    const dayRow = root.querySelector(".timeline-edit-days");
    assert(dayRow.querySelectorAll(".day").length === 7 && dayRow.scrollWidth <= dayRow.clientWidth, "narrow cards keep all seven day selectors visible without horizontal overflow");
  } finally {
    cardSurface.style.width = originalWidth;
  }
  click(".timeline-actions-row .planner-action-button");
  await waitFor(() => !root.querySelector(".schedule-grouping"), "responsive check edit mode to finish");

  output.dataset.status = "passed";
  output.textContent = `${results.join("\n")}\n\n${results.length} checks passed.`;
} catch (error) {
  output.dataset.status = "failed";
  output.textContent = `${results.join("\n")}${results.length ? "\n" : ""}FAIL ${error.message}`;
  console.error("Card UI regression tests failed", error);
}

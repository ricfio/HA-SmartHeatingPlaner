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
  const checkSelectedListPlacement = () => {
    const overview = root.querySelector(".timeline-overview");
    const actions = root.querySelector(".timeline-actions-row");
    const list = root.querySelector(".timeline-selection-details") || root.querySelector(".slots");
    return Boolean(overview && actions && list &&
      overview.nextElementSibling === actions && actions.nextElementSibling === list);
  };

  await waitFor(() => groupButtons().length >= 2, "timeline groups to render");
  assert(root.querySelectorAll(".timeline-selection-details").length === 0, "view starts without a schedule list");
  assert(root.querySelectorAll(".timeline-actions-row").length === 0, "view starts without the timeline action row");

  clickGroup(0);
  assert(selectedGroups().length === 1 && selectedGroups()[0] === groupButtons()[0], "view selects exactly one timeline");
  assert(root.querySelectorAll(".timeline-selection-details").length === 1, "selection shows one schedule list");
  assert(checkSelectedListPlacement(), "schedule list appears below the timeline action row");
  await pause();
  assert(getComputedStyle(groupButtons()[1].closest(".timeline-group")).opacity === "0.38", "unselected timeline is dimmed");

  clickGroup(1);
  assert(selectedGroups().length === 1 && selectedGroups()[0] === groupButtons()[1], "selecting another timeline moves the selection");
  assert(root.querySelectorAll(".timeline-selection-details").length === 1, "switching timelines keeps a single schedule list");
  clickGroup(1);
  assert(selectedGroups().length === 0, "clicking the selected timeline deselects it in view mode");
  assert(root.querySelectorAll(".timeline-selection-details").length === 0, "deselecting hides the schedule list");
  assert(root.querySelectorAll(".timeline-actions-row").length === 0, "deselecting hides the timeline action row");
  await pause();
  assert(groupButtons().every((button) => getComputedStyle(button.closest(".timeline-group")).opacity === "1"), "all timelines return to full opacity");

  clickGroup(0);
  click(".timeline-actions-row [data-action='edit-schedule']");
  await waitFor(() => root.querySelector(".schedule-grouping"), "edit mode to start");
  assert(selectedGroups().length === 1 && selectedGroups()[0] === groupButtons()[0], "entering edit preserves the selected timeline");
  assert(root.querySelector(".schedule-savebar"), "edit mode shows the save bar before changes");
  assert(root.querySelector(".schedule-savebar [data-action='discard']").disabled, "discard starts disabled before changes");
  assert(root.querySelector(".schedule-savebar [data-action='save']").disabled, "save starts disabled before changes");
  assert(checkSelectedListPlacement(), "edit mode keeps its selected schedule below the action row");
  const actionRowGrouping = root.querySelector(".timeline-actions-row .schedule-grouping");
  assert(actionRowGrouping?.querySelectorAll("[data-action='schedule-grouping']").length === 3 &&
    actionRowGrouping.querySelector("[data-action='toggle-edit-timelines']"), "all timeline controls share the edit action row");
  click(".timeline-actions-row [data-action='toggle-edit-timelines']");
  assert(!root.querySelector(".timeline-overview") && root.querySelector(".timeline-single-edit"), "timeline view toggle switches to the focused editor");
  click(".timeline-actions-row [data-action='toggle-edit-timelines']");
  assert(root.querySelector(".timeline-overview"), "timeline view toggle restores the full overview");

  clickGroup(0);
  assert(selectedGroups().length === 1, "clicking the selected timeline cannot deselect it in edit mode");
  clickGroup(1);
  assert(selectedGroups().length === 1 && selectedGroups()[0] === groupButtons()[1], "edit mode can move selection to another timeline");
  assert(root.querySelectorAll(".slots").length === 1, "edit mode shows only the selected schedule editor");
  click(".timeline-actions-row [data-action='discard']");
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
    const viewToggle = root.querySelector(".timeline-actions-row [data-action='toggle-edit-timelines']");
    assert(getComputedStyle(viewToggle.querySelector("span")).display !== "none", "wide edit toolbar shows the timeline toggle label");
    const toolbar = root.querySelector(".timeline-actions-row");
    assert(toolbar.scrollWidth <= toolbar.clientWidth, "wide edit controls fit within the toolbar");
    cardSurface.style.width = "320px";
    await pause();
    const row = root.querySelector(".timeline-group");
    assert(getComputedStyle(row).gridTemplateColumns.trim().split(/\s+/).length === 1, "narrow cards stack labels above timelines");
    assert(row.querySelector(".timeline").getBoundingClientRect().width >= row.getBoundingClientRect().width - 1, "narrow timelines use the full row width");
    assert(getComputedStyle(viewToggle.querySelector("span")).display === "none" && viewToggle.getAttribute("aria-label"), "narrow edit toolbar keeps an accessible icon-only toggle");
    assert(toolbar.scrollWidth <= toolbar.clientWidth, "narrow edit controls fit without horizontal overflow");
  } finally {
    cardSurface.style.width = originalWidth;
  }
  click(".timeline-actions-row [data-action='discard']");
  await waitFor(() => !root.querySelector(".schedule-grouping"), "responsive check edit mode to cancel");

  output.dataset.status = "passed";
  output.textContent = `${results.join("\n")}\n\n${results.length} checks passed.`;
} catch (error) {
  output.dataset.status = "failed";
  output.textContent = `${results.join("\n")}${results.length ? "\n" : ""}FAIL ${error.message}`;
  console.error("Card UI regression tests failed", error);
}

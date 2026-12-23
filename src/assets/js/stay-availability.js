// Only the cutoff uses Gudauri time. Selected dates are plain calendar days.
const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tbilisi" });

export function propertyDate(now = Date.now()) {
  return calendar.format(now);
}

export function onPropertyDateChange(callback) {
  let today = propertyDate();
  function checkDay() {
    const current = propertyDate();
    if (today === current) return;
    today = current;
    callback(today);
  }
  window.addEventListener("pageshow", checkDay);
  document.addEventListener("visibilitychange", checkDay);
  window.setInterval(checkDay, 30000);
}

export function ymd(date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function parseYmd(key) {
  return new Date(key + "T00:00:00");
}

export function nextDay(key) {
  const day = parseYmd(key);
  day.setDate(day.getDate() + 1);
  return ymd(day);
}

function isDate(key) {
  return /^\d{4}-\d{2}-\d{2}$/.test(key) && ymd(parseYmd(key)) === key;
}

export function readStay(params) {
  const checkin = params.get("checkin");
  const checkout = params.get("checkout");
  if (isDate(checkin) && isDate(checkout) && checkin >= propertyDate() &&
      checkout > checkin) {
    return { checkin, checkout };
  }
  return null;
}

export async function fetchAvailability(slug, from, to) {
  const base = window.SKILUXE_CONFIG.apiBase;
  const query = new URLSearchParams({ from, to });
  const res = await fetch(`${base}/api/apartments/${encodeURIComponent(slug)}/availability?${query}`, { cache: "no-store" });
  if (!res.ok) throw new Error("Availability request failed");
  const data = await res.json();
  if (!data.dates || typeof data.dates !== "object") throw new Error("Missing availability");
  if (Array.isArray(data.dates)) {
    return Object.fromEntries(data.dates.map(({ date, status }) => [date, status]));
  }
  return data.dates;
}

export function isBlockedNight(key, statusByDate) {
  return statusByDate[key] === "blocked" || statusByDate[key] === "pending";
}

export function isRangeUnavailable(checkin, checkout, statusByDate) {
  // The guest occupies the check-in night and leaves before the checkout night.
  return Object.keys(statusByDate).some(key =>
    key >= checkin && key < checkout && isBlockedNight(key, statusByDate));
}

export function fetchStayAvailability(slug, stay) {
  return fetchAvailability(slug, stay.checkin, stay.checkout);
}

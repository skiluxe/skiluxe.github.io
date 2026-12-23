// Check-in dates are calendar days in Gudauri, regardless of the visitor's time zone.
const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tbilisi" });

export function propertyDate(now = Date.now()): string {
  return calendar.format(now);
}

import { Hono } from "hono";
import type { Env, Booking } from "../types";
import { clearSessionCookie, createSession, isPasswordHashFormat, verifyPassword, verifySession } from "../lib/auth";
import { LoginInput, SeasonInput, PromotionInput, CouponInput, IcalSourceInput, DateOverrideInput } from "../lib/validate";
import { audit, getApartmentBySlug, listDateOverrides, listSeasons } from "../lib/db";
import { nightlyRates, ymd } from "../lib/pricing";
import { bookingConfirmationEmail, sendEmail, type ConfirmationBooking } from "../lib/notify";

export const adminRoutes = new Hono<{ Bindings: Env }>();

// Middleware: all routes except /login require valid session
adminRoutes.use("*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (path.endsWith("/admin/login")) return next();
  const ok = await verifySession(c.env, c.req.header("Cookie") ?? null);
  if (!ok) return c.json({ error: "unauthorized" }, 401);
  return next();
});

adminRoutes.post("/login", async (c) => {
  const ip = c.req.header("CF-Connecting-IP") || "unknown";
  const rlKey = `ratelimit:login:${ip}`;
  const count = parseInt((await c.env.KV.get(rlKey)) || "0", 10);
  if (count >= 20) return c.json({ error: "rate_limited" }, 429);

  const body = await c.req.json().catch(() => ({}));
  const parsed = LoginInput.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid_input" }, 400);
  if (!c.env.ADMIN_PASSWORD_HASH) return c.json({ error: "not_configured" }, 503);
  if (!isPasswordHashFormat(c.env.ADMIN_PASSWORD_HASH)) {
    return c.json({ error: "hash_misconfigured" }, 503);
  }
  const ok = await verifyPassword(parsed.data.password, c.env.ADMIN_PASSWORD_HASH);
  if (!ok) {
    await c.env.KV.put(rlKey, String(count + 1), { expirationTtl: 3600 });
    try {
      await audit(c.env.DB, "admin", "login.failed", null, null, { ip });
    } catch (e) {
      console.error("audit login.failed:", e);
    }
    return c.json({ error: "invalid_credentials" }, 401);
  }
  const { cookie } = await createSession(c.env);
  await audit(c.env.DB, "admin", "login.success", null, null, { ip });
  return new Response(JSON.stringify({ ok: true }), {
    headers: { "Content-Type": "application/json", "Set-Cookie": cookie },
  });
});

adminRoutes.post("/logout", async (c) => {
  return new Response(JSON.stringify({ ok: true }), {
    headers: { "Content-Type": "application/json", "Set-Cookie": clearSessionCookie() },
  });
});

adminRoutes.get("/me", async (c) => c.json({ ok: true }));

// ------- Bookings -------
adminRoutes.get("/bookings", async (c) => {
  const status = c.req.query("status");
  const apt = c.req.query("apartment");
  const conditions: string[] = [];
  const binds: any[] = [];
  if (status) { conditions.push("status = ?"); binds.push(status); }
  if (apt) {
    conditions.push("apartment_id = (SELECT id FROM apartments WHERE slug = ?)");
    binds.push(apt);
  }
  const view = c.req.query("view");
  let order = "b.created_at DESC, b.id DESC";
  let offset = 0;
  const pageSize = 200;
  if (view != null) {
    const now = new Date();
    const today = now.toLocaleDateString("en-CA", {
      timeZone: "Asia/Tbilisi", year: "numeric", month: "2-digit", day: "2-digit",
    });
    const live = "(b.status = 'confirmed' OR (b.status = 'pending' AND (b.hold_expires_at IS NULL OR b.hold_expires_at >= ?)))";
    switch (view) {
      case "upcoming":
        conditions.push(live, "b.checkin >= ?");
        binds.push(now.getTime(), today);
        order = "b.checkin, b.id";
        break;
      case "active":
        conditions.push(live, "b.checkin <= ? AND b.checkout > ?");
        binds.push(now.getTime(), today, today);
        order = "b.checkout, b.id";
        break;
      case "past":
        conditions.push(live, "b.checkout <= ?");
        binds.push(now.getTime(), today);
        order = "b.checkout DESC, b.id DESC";
        break;
      case "cancelled":
        conditions.push("b.status = 'cancelled'");
        break;
      case "expired":
        conditions.push("(b.status = 'expired' OR (b.status = 'pending' AND b.hold_expires_at < ?))");
        binds.push(now.getTime());
        break;
      case "all":
        break;
      default:
        return c.json({ error: "invalid_view" }, 400);
    }
    offset = Number(c.req.query("offset") || 0);
    if (!Number.isSafeInteger(offset) || offset < 0) return c.json({ error: "invalid_offset" }, 400);
  }
  const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
  const { results } = await c.env.DB.prepare(
    `SELECT b.*, a.slug AS apartment_slug, a.unit_label AS apartment_label
     FROM bookings b JOIN apartments a ON a.id = b.apartment_id
     ${where}
     ORDER BY ${order}
     LIMIT ? OFFSET ?`
  ).bind(...binds, view ? pageSize + 1 : pageSize, offset).all<Booking>();
  const bookings = results || [];
  if (!view) return c.json({ bookings });
  return c.json({ bookings: bookings.slice(0, pageSize), has_more: bookings.length > pageSize });
});

adminRoutes.get("/bookings/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const row = await c.env.DB.prepare(
    `SELECT b.*, a.slug AS apartment_slug, a.unit_label AS apartment_label
     FROM bookings b JOIN apartments a ON a.id = b.apartment_id
     WHERE b.id = ?`
  ).bind(id).first();
  if (!row) return c.json({ error: "not_found" }, 404);
  return c.json(row);
});

async function notifyConfirmedGuest(env: Env, booking: ConfirmationBooking) {
  let status = "failed";
  try {
    const mail = await bookingConfirmationEmail(booking);
    const recipient = { email: booking.guest_email, name: booking.guest_name };
    const result = await sendEmail(env, [recipient], mail.subject, mail.text, mail.html);
    if (result.ok) status = "accepted";
  } catch (error) {
    console.error("Booking confirmation email failed", booking.id, error);
  }
  try {
    await audit(env.DB, "admin", "booking.confirm", "bookings", booking.id, { confirmation_email: status });
  } catch (error) {
    console.error("audit booking.confirm:", booking.id, error);
  }
  return status;
}

adminRoutes.post("/bookings/:id/confirm", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const b = await c.env.DB.prepare(
    `SELECT b.*, a.slug, a.unit_label, a.complex
     FROM bookings b JOIN apartments a ON a.id = b.apartment_id
     WHERE b.id = ?`
  ).bind(id).first<ConfirmationBooking>();
  if (!b) return c.json({ error: "not_found" }, 404);
  if (b.status !== "pending") return c.json({ error: "wrong_status", current: b.status }, 409);
  // Only the request that transitions the booking may email the guest.
  const result = await c.env.DB.prepare(
    `UPDATE bookings SET status = 'confirmed', confirmed_at = ?, hold_expires_at = NULL
     WHERE id = ? AND status = 'pending'`
  ).bind(Date.now(), id).run();
  if (!result.meta.changes) return c.json({ error: "wrong_status" }, 409);

  const notification = notifyConfirmedGuest(c.env, b);
  // Keep the send alive even if the admin closes the tab while waiting.
  c.executionCtx.waitUntil(notification);
  return c.json({ ok: true, confirmation_email: await notification });
});

adminRoutes.post("/bookings/:id/cancel", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const body = await c.req.json().catch(() => ({}));
  const reason: string = body?.reason || "";
  const b = await c.env.DB.prepare("SELECT * FROM bookings WHERE id = ?").bind(id).first<Booking>();
  if (!b) return c.json({ error: "not_found" }, 404);
  if (b.status === "cancelled" || b.status === "expired") return c.json({ error: "wrong_status" }, 409);
  await c.env.DB.prepare(
    "UPDATE bookings SET status = 'cancelled', cancelled_at = ?, notes = COALESCE(notes,'') || ? WHERE id = ?"
  ).bind(Date.now(), reason ? `\nCancelled: ${reason}` : "", id).run();
  await audit(c.env.DB, "admin", "booking.cancel", "bookings", id, { reason });
  return c.json({ ok: true });
});

// ------- Apartments -------
adminRoutes.get("/apartments", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM apartments ORDER BY id").all();
  return c.json({ apartments: results || [] });
});

adminRoutes.get("/apartments/:slug/nightly-rates", async (c) => {
  const month = c.req.query("month") || "";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return c.json({ error: "invalid_month" }, 400);
  const from = month + "-01";
  const nextMonth = new Date(from + "T00:00:00Z");
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const to = ymd(nextMonth);
  const apartment = await getApartmentBySlug(c.env.DB, c.req.param("slug"));
  if (!apartment) return c.json({ error: "not_found" }, 404);
  const [seasons, overrides] = await Promise.all([
    listSeasons(c.env.DB, apartment.id),
    listDateOverrides(c.env.DB, apartment.id, from, to),
  ]);
  const byDate = new Map(overrides.map((o) => [o.date, o]));
  return c.json({ currency: apartment.currency, nights: nightlyRates(apartment, seasons, byDate, from, to) });
});

adminRoutes.patch("/apartments/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const body = await c.req.json().catch(() => ({}));
  const updates: string[] = [];
  const binds: any[] = [];
  for (const field of ["base_rate", "currency", "amenities_json", "max_guests"]) {
    if (body[field] !== undefined) {
      updates.push(`${field} = ?`);
      binds.push(body[field]);
    }
  }
  if (updates.length === 0) return c.json({ error: "nothing_to_update" }, 400);
  binds.push(id);
  await c.env.DB.prepare(`UPDATE apartments SET ${updates.join(", ")} WHERE id = ?`).bind(...binds).run();
  await audit(c.env.DB, "admin", "apartment.update", "apartments", id, body);
  return c.json({ ok: true });
});

// ------- Seasons -------
adminRoutes.get("/seasons", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM seasons ORDER BY priority DESC, start_date").all();
  return c.json({ seasons: results || [] });
});

adminRoutes.post("/seasons", async (c) => {
  const parsed = SeasonInput.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid_input", details: parsed.error.flatten() }, 400);
  const s = parsed.data;
  const res = await c.env.DB.prepare(
    "INSERT INTO seasons (apartment_id, name, start_date, end_date, multiplier, override_rate, priority) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING"
  ).bind(s.apartment_id ?? null, s.name, s.start_date, s.end_date, s.multiplier, s.override_rate ?? null, s.priority).run();
  if (!res.meta.changes) return c.json({ error: "duplicate_season" }, 409);
  await audit(c.env.DB, "admin", "season.create", "seasons", Number(res.meta.last_row_id), s);
  return c.json({ id: Number(res.meta.last_row_id) }, 201);
});

adminRoutes.patch("/seasons/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const parsed = SeasonInput.partial().safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid_input" }, 400);
  const fields: string[] = [];
  const binds: any[] = [];
  for (const [k, v] of Object.entries(parsed.data)) {
    if (v === undefined) continue;
    fields.push(`${k} = ?`); binds.push(v);
  }
  if (!fields.length) return c.json({ error: "nothing" }, 400);
  binds.push(id);
  const result = await c.env.DB.prepare(`UPDATE OR IGNORE seasons SET ${fields.join(", ")} WHERE id = ?`).bind(...binds).run();
  if (!result.meta.changes) {
    const exists = await c.env.DB.prepare("SELECT id FROM seasons WHERE id = ?").bind(id).first();
    return exists ? c.json({ error: "duplicate_season" }, 409) : c.json({ error: "not_found" }, 404);
  }
  return c.json({ ok: true });
});

adminRoutes.delete("/seasons/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  await c.env.DB.prepare("DELETE FROM seasons WHERE id = ?").bind(id).run();
  await audit(c.env.DB, "admin", "season.delete", "seasons", id, null);
  return c.json({ ok: true });
});

// ------- Promotions -------
adminRoutes.get("/promotions", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM promotions ORDER BY id").all();
  return c.json({ promotions: results || [] });
});

adminRoutes.post("/promotions", async (c) => {
  const parsed = PromotionInput.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid_input" }, 400);
  const p = parsed.data;
  const res = await c.env.DB.prepare(
    "INSERT INTO promotions (apartment_id, kind, active, params_json, stackable) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING"
  ).bind(p.apartment_id ?? null, p.kind, p.active ? 1 : 0, JSON.stringify(p.params), p.stackable ? 1 : 0).run();
  if (!res.meta.changes) return c.json({ error: "duplicate_promotion" }, 409);
  await audit(c.env.DB, "admin", "promotion.create", "promotions", Number(res.meta.last_row_id), p);
  return c.json({ id: Number(res.meta.last_row_id) }, 201);
});

adminRoutes.patch("/promotions/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const body = await c.req.json().catch(() => ({}));
  const fields: string[] = [];
  const binds: any[] = [];
  if (body.active !== undefined) { fields.push("active = ?"); binds.push(body.active ? 1 : 0); }
  if (body.params !== undefined) {
    const params = PromotionInput.shape.params.passthrough().safeParse(body.params);
    if (!params.success) return c.json({ error: "invalid_input" }, 400);
    fields.push("params_json = ?");
    binds.push(JSON.stringify(params.data));
  }
  if (body.stackable !== undefined) { fields.push("stackable = ?"); binds.push(body.stackable ? 1 : 0); }
  if (!fields.length) return c.json({ error: "nothing" }, 400);
  binds.push(id);
  const result = await c.env.DB.prepare(`UPDATE OR IGNORE promotions SET ${fields.join(", ")} WHERE id = ?`).bind(...binds).run();
  if (!result.meta.changes) {
    const exists = await c.env.DB.prepare("SELECT id FROM promotions WHERE id = ?").bind(id).first();
    return exists ? c.json({ error: "duplicate_promotion" }, 409) : c.json({ error: "not_found" }, 404);
  }
  return c.json({ ok: true });
});

adminRoutes.delete("/promotions/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  await c.env.DB.prepare("DELETE FROM promotions WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

// ------- Coupons -------
adminRoutes.get("/coupons", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM coupons ORDER BY code").all();
  return c.json({ coupons: results || [] });
});

adminRoutes.post("/coupons", async (c) => {
  const parsed = CouponInput.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid_input" }, 400);
  const p = parsed.data;
  const code = p.code.trim().toUpperCase();
  try {
    const res = await c.env.DB.prepare(
      "INSERT INTO coupons (code, percent, active) VALUES (?, ?, ?)"
    ).bind(code, p.percent, p.active ? 1 : 0).run();
    await audit(c.env.DB, "admin", "coupon.create", "coupons", Number(res.meta.last_row_id), { code, percent: p.percent });
    return c.json({ id: Number(res.meta.last_row_id) }, 201);
  } catch (e: any) {
    if (String(e?.message || "").includes("UNIQUE")) return c.json({ error: "duplicate_code" }, 409);
    throw e;
  }
});

adminRoutes.patch("/coupons/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const body = await c.req.json().catch(() => ({}));
  const fields: string[] = [];
  const binds: any[] = [];
  if (body.percent !== undefined) { fields.push("percent = ?"); binds.push(body.percent); }
  if (body.active !== undefined) { fields.push("active = ?"); binds.push(body.active ? 1 : 0); }
  if (body.code !== undefined) {
    const code = String(body.code).trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,32}$/.test(code)) return c.json({ error: "invalid_code" }, 400);
    fields.push("code = ?");
    binds.push(code);
  }
  if (!fields.length) return c.json({ error: "nothing" }, 400);
  binds.push(id);
  try {
    await c.env.DB.prepare(`UPDATE coupons SET ${fields.join(", ")} WHERE id = ?`).bind(...binds).run();
    return c.json({ ok: true });
  } catch (e: any) {
    if (String(e?.message || "").includes("UNIQUE")) return c.json({ error: "duplicate_code" }, 409);
    throw e;
  }
});

adminRoutes.delete("/coupons/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  await c.env.DB.prepare("DELETE FROM coupons WHERE id = ?").bind(id).run();
  await audit(c.env.DB, "admin", "coupon.delete", "coupons", id, null);
  return c.json({ ok: true });
});

// ------- iCal sources -------
adminRoutes.get("/ical-sources", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT s.*, a.slug AS apartment_slug FROM ical_sources s JOIN apartments a ON a.id = s.apartment_id ORDER BY a.slug, s.id"
  ).all();
  return c.json({ sources: results || [] });
});

adminRoutes.post("/ical-sources", async (c) => {
  const parsed = IcalSourceInput.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid_input" }, 400);
  const s = parsed.data;
  const res = await c.env.DB.prepare(
    "INSERT INTO ical_sources (apartment_id, label, url, active) VALUES (?, ?, ?, ?)"
  ).bind(s.apartment_id, s.label, s.url, s.active ? 1 : 0).run();
  await audit(c.env.DB, "admin", "ical_source.create", "ical_sources", Number(res.meta.last_row_id), s);
  return c.json({ id: Number(res.meta.last_row_id) }, 201);
});

adminRoutes.patch("/ical-sources/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const body = await c.req.json().catch(() => ({}));
  const fields: string[] = [];
  const binds: any[] = [];
  for (const k of ["label", "url"]) if (body[k] !== undefined) { fields.push(`${k} = ?`); binds.push(body[k]); }
  if (body.active !== undefined) { fields.push("active = ?"); binds.push(body.active ? 1 : 0); }
  if (!fields.length) return c.json({ error: "nothing" }, 400);
  binds.push(id);
  await c.env.DB.prepare(`UPDATE ical_sources SET ${fields.join(", ")} WHERE id = ?`).bind(...binds).run();
  return c.json({ ok: true });
});

adminRoutes.delete("/ical-sources/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  await c.env.DB.prepare("DELETE FROM ical_sources WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

adminRoutes.post("/ical-sources/:id/sync-now", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const { syncOneSource } = await import("../jobs/sync-ical");
  const result = await syncOneSource(c.env, id);
  return c.json(result);
});

// ------- Date overrides -------
adminRoutes.get("/date-overrides", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM date_overrides ORDER BY apartment_id, date").all();
  return c.json({ overrides: results || [] });
});

adminRoutes.post("/date-overrides", async (c) => {
  const parsed = DateOverrideInput.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid_input" }, 400);
  const o = parsed.data;
  const res = await c.env.DB.prepare(
    "INSERT INTO date_overrides (apartment_id, date, rate, note) VALUES (?, ?, ?, ?) ON CONFLICT(apartment_id, date) DO UPDATE SET rate = excluded.rate, note = excluded.note"
  ).bind(o.apartment_id, o.date, o.rate, o.note || null).run();
  return c.json({ ok: true, id: Number(res.meta.last_row_id) });
});

adminRoutes.delete("/date-overrides/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  await c.env.DB.prepare("DELETE FROM date_overrides WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

// ------- Conflicts (bookings overlapping ical_events) -------
adminRoutes.get("/conflicts", async (c) => {
  const { results } = await c.env.DB.prepare(`
    SELECT b.id AS booking_id, b.status, b.checkin, b.checkout, b.guest_name,
           a.slug AS apartment_slug,
           e.id AS event_id, e.start_date AS event_start, e.end_date AS event_end,
           s.label AS source_label, s.url AS source_url
    FROM bookings b
    JOIN apartments a ON a.id = b.apartment_id
    JOIN ical_events e ON e.apartment_id = b.apartment_id
       AND NOT (e.end_date <= b.checkin OR e.start_date >= b.checkout)
    JOIN ical_sources s ON s.id = e.source_id
    WHERE b.status IN ('pending','confirmed')
    ORDER BY b.checkin
  `).all();
  return c.json({ conflicts: results || [] });
});

// ------- Audit log -------
adminRoutes.get("/audit", async (c) => {
  const limit = Math.min(parseInt(c.req.query("limit") || "100", 10), 500);
  const { results } = await c.env.DB.prepare("SELECT * FROM audit_log ORDER BY ts DESC LIMIT ?").bind(limit).all();
  return c.json({ events: results || [] });
});

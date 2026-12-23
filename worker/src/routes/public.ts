import { Hono } from "hono";
import { z } from "zod";
import type { Env, Apartment, Booking } from "../types";
import {
  getApartmentBySlug,
  listApartments,
  listSeasons,
  listDateOverrides,
  listActivePromotions,
  resolveCoupon,
  bookingsForApartmentRange,
  icalEventsForApartmentRange,
  isRangeAvailable,
  audit,
} from "../lib/db";
import { quote as buildQuote, nightsBetween, ymd } from "../lib/pricing";
import { propertyDate } from "../lib/property-date";
import { BookingInput, QuoteInput } from "../lib/validate";
import { bookingGuestEmail, bookingOwnerEmail, sendEmail, sendWhatsApp } from "../lib/notify";
import { signToken } from "../lib/auth";
import { isTbcConfigured, createTbcPayment, tbcApprovalUrl } from "../lib/tbc-pay";

export const publicRoutes = new Hono<{ Bindings: Env }>();

publicRoutes.get("/apartments", async (c) => {
  const apartments = await listApartments(c.env.DB);
  c.header("Cache-Control", "no-store");
  return c.json({
    apartments: apartments.map((a) => ({
      slug: a.slug,
      complex: a.complex,
      unit_label: a.unit_label,
      bedrooms: a.bedrooms,
      max_guests: a.max_guests,
      area_sqm: a.area_sqm,
      base_rate: a.base_rate,
      currency: a.currency,
      amenities: parseJson(a.amenities_json) || [],
    })),
  });
});

publicRoutes.get("/apartments/:slug", async (c) => {
  const slug = c.req.param("slug");
  const apt = await getApartmentBySlug(c.env.DB, slug);
  if (!apt) return c.json({ error: "not_found" }, 404);
  return c.json({
    slug: apt.slug,
    complex: apt.complex,
    unit_label: apt.unit_label,
    bedrooms: apt.bedrooms,
    max_guests: apt.max_guests,
    area_sqm: apt.area_sqm,
    base_rate: apt.base_rate,
    currency: apt.currency,
    amenities: parseJson(apt.amenities_json) || [],
  });
});

publicRoutes.get("/apartments/:slug/availability", async (c) => {
  const slug = c.req.param("slug");
  const fromQ = c.req.query("from");
  const toQ = c.req.query("to");
  const today = propertyDate();
  const defaultFrom = today.slice(0, 7) + "-01";
  const end = new Date(defaultFrom + "T00:00:00Z");
  end.setUTCMonth(end.getUTCMonth() + 6);
  const defaultTo = ymd(end);
  const from = (fromQ && /^\d{4}-\d{2}-\d{2}$/.test(fromQ)) ? fromQ : defaultFrom;
  const to = (toQ && /^\d{4}-\d{2}-\d{2}$/.test(toQ)) ? toQ : defaultTo;
  // Bound the number of past dates we materialize for public calendar queries.
  if (nightsBetween(from, to < today ? to : today) > 366) {
    return c.json({ error: "invalid_range" }, 400);
  }

  const apt = await getApartmentBySlug(c.env.DB, slug);
  if (!apt) return c.json({ error: "not_found" }, 404);

  const [bookings, icalEvents] = await Promise.all([
    bookingsForApartmentRange(c.env.DB, apt.id, from, to),
    icalEventsForApartmentRange(c.env.DB, apt.id, from, to),
  ]);

  const statusByDate: Record<string, "available" | "pending" | "blocked"> = {};
  const setRange = (start: string, end: string, status: "pending" | "blocked") => {
    let cur = new Date((start < from ? from : start) + "T00:00:00Z");
    const stopAt = new Date((end > to ? to : end) + "T00:00:00Z").getTime();
    while (cur.getTime() < stopAt) {
      const key = cur.toISOString().slice(0, 10);
      if (statusByDate[key] !== "blocked") statusByDate[key] = status;
      cur = new Date(cur.getTime() + 86400000);
    }
  };

  // A calendar feed can omit past nights. Missing dates normally mean available.
  setRange(from, today, "blocked");
  for (const b of bookings) {
    setRange(b.checkin, b.checkout, b.status === "confirmed" ? "blocked" : "pending");
  }
  for (const e of icalEvents) {
    setRange(e.start_date, e.end_date, "blocked");
  }

  c.header("Cache-Control", "no-store");
  return c.json({ from, to, dates: statusByDate });
});

publicRoutes.post("/apartments/:slug/quote", async (c) => {
  const slug = c.req.param("slug");
  const body = await c.req.json().catch(() => ({}));
  const parsed = QuoteInput.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid_input", details: parsed.error.flatten() }, 400);

  const { checkin, checkout, guests, infants, non_refundable, coupon_code } = parsed.data;
  if (nightsBetween(checkin, checkout) < 1) return c.json({ error: "invalid_range" }, 400);

  const apt = await getApartmentBySlug(c.env.DB, slug);
  if (!apt) return c.json({ error: "not_found" }, 404);
  if (guests + infants > apt.max_guests) return c.json({ error: "too_many_guests", max: apt.max_guests }, 400);

  const couponRequested = (coupon_code || "").trim();
  const coupon = couponRequested ? await resolveCoupon(c.env.DB, couponRequested) : null;
  const couponInvalid = !!couponRequested && !coupon;

  const available = await isRangeAvailable(c.env.DB, apt.id, checkin, checkout);
  if (!available) return c.json({ error: "unavailable" }, 409);

  const [seasons, overrides, promos] = await Promise.all([
    listSeasons(c.env.DB, apt.id),
    listDateOverrides(c.env.DB, apt.id, checkin, checkout),
    listActivePromotions(c.env.DB, apt.id),
  ]);
  const overridesByDate = new Map(overrides.map((o) => [o.date, o]));
  const q = buildQuote(apt, seasons, overridesByDate, promos, checkin, checkout, {
    non_refundable,
    paying_guests: guests,
    infants,
    coupon: coupon ? { code: coupon.code.toUpperCase(), percent: coupon.percent } : null,
  });
  return c.json({ ...q, coupon_error: couponInvalid ? "invalid_coupon" : null });
});

publicRoutes.post("/bookings", async (c) => {
  // Rate-limit by IP
  const ip = c.req.header("CF-Connecting-IP") || "unknown";
  const rlKey = `ratelimit:booking:${ip}`;
  const count = parseInt((await c.env.KV.get(rlKey)) || "0", 10);
  if (count >= 15) return c.json({ error: "rate_limited", retry_after_sec: 600 }, 429);
  await c.env.KV.put(rlKey, String(count + 1), { expirationTtl: 600 });

  const body = await c.req.json().catch(() => ({}));
  const parsed = BookingInput.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid_input", details: parsed.error.flatten() }, 400);
  const { apartment_slug, checkin, checkout, guests_count, infants_count, non_refundable, coupon_code, payment_mode, guest } = parsed.data;
  if (nightsBetween(checkin, checkout) < 1) return c.json({ error: "min_stay" }, 400);

  const apt = await getApartmentBySlug(c.env.DB, apartment_slug);
  if (!apt) return c.json({ error: "not_found" }, 404);
  if (guests_count + infants_count > apt.max_guests) return c.json({ error: "too_many_guests", max: apt.max_guests }, 400);

  const couponRequested = (coupon_code || "").trim();
  const coupon = couponRequested ? await resolveCoupon(c.env.DB, couponRequested) : null;
  if (couponRequested && !coupon) return c.json({ error: "invalid_coupon" }, 400);

  const available = await isRangeAvailable(c.env.DB, apt.id, checkin, checkout);
  if (!available) return c.json({ error: "unavailable" }, 409);

  const [seasons, overrides, promos] = await Promise.all([
    listSeasons(c.env.DB, apt.id),
    listDateOverrides(c.env.DB, apt.id, checkin, checkout),
    listActivePromotions(c.env.DB, apt.id),
  ]);
  const overridesByDate = new Map(overrides.map((o) => [o.date, o]));
  const q = buildQuote(apt, seasons, overridesByDate, promos, checkin, checkout, {
    non_refundable,
    paying_guests: guests_count,
    infants: infants_count,
    coupon: coupon ? { code: coupon.code.toUpperCase(), percent: coupon.percent } : null,
  });

  const holdMs = (parseInt(c.env.HOLD_HOURS || "24", 10) || 24) * 60 * 60 * 1000;
  const holdExpires = Date.now() + holdMs;
  const appliedCouponCode = coupon ? coupon.code.toUpperCase() : null;

  const result = await c.env.DB.prepare(
    `INSERT INTO bookings (apartment_id, checkin, checkout, guest_name, guest_email, guest_phone, guest_lang, guests_count, status, non_refundable, quote_json, total_amount, currency, notes, hold_expires_at, coupon_code)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    apt.id,
    checkin,
    checkout,
    guest.name,
    guest.email,
    guest.phone || null,
    guest.lang || null,
    guests_count,
    non_refundable ? 1 : 0,
    JSON.stringify(q),
    q.total,
    q.currency,
    guest.notes || null,
    holdExpires,
    appliedCouponCode
  ).run();

  const bookingId = Number(result.meta.last_row_id);
  try {
    await audit(c.env.DB, "guest", "booking.create", "bookings", bookingId, { slug: apt.slug, ip, total: q.total });
  } catch (e) {
    console.error("audit booking.create:", e);
  }

  const reference = `SL-${String(bookingId).padStart(5, "0")}`;

  // Online payment via TBC Checkout when guest chose pay and merchant credentials are configured
  if (payment_mode === "pay" && isTbcConfigured(c.env)) {
    try {
      const lookupToken = await signToken(c.env, `booking:${bookingId}`);
      const lang = guest.lang || "en";
      const returnUrl = `${c.env.SITE_ORIGIN}/${lang}/booking/payment/?id=${bookingId}&token=${lookupToken}`;
      const callbackUrl = `${new URL(c.req.url).origin}/api/payments/tbc/callback`;
      const payment = await createTbcPayment(c.env, {
        amountMinor: q.total,
        currency: q.currency,
        merchantPaymentId: reference,
        description: `SkiLuxe ${reference}`,
        returnUrl,
        callbackUrl,
        userIp: ip !== "unknown" ? ip : undefined,
        lang,
      });
      const paymentUrl = tbcApprovalUrl(payment);
      if (!paymentUrl) throw new Error("TBC payment missing approval_url");

      await c.env.DB.prepare(
        "UPDATE bookings SET tbc_pay_id = ?, payment_status = 'created' WHERE id = ?"
      ).bind(payment.payId, bookingId).run();

      return c.json({
        booking_id: bookingId,
        reference,
        status: "pending",
        hold_expires_at: holdExpires,
        total: q.total,
        currency: q.currency,
        payment_url: paymentUrl,
        payment_required: true,
      }, 201);
    } catch (e) {
      console.error("TBC payment init failed:", e);
      await c.env.DB.prepare("UPDATE bookings SET status = 'cancelled', cancelled_at = ? WHERE id = ?")
        .bind(Date.now(), bookingId)
        .run();
      return c.json({ error: "payment_init_failed" }, 502);
    }
  }

  // Offline hold flow (no TBC credentials)
  // Fire and forget notifications
  c.executionCtx.waitUntil(notifyOwnerAndGuest(c.env, bookingId, apt, {
    id: bookingId,
    guest_name: guest.name,
    guest_email: guest.email,
    guest_phone: guest.phone || null,
    guest_lang: guest.lang || null,
    checkin,
    checkout,
    guests_count,
    total_amount: q.total,
    currency: q.currency,
    notes: guest.notes || null,
  }));

  return c.json({
    booking_id: bookingId,
    reference,
    status: "pending",
    hold_expires_at: holdExpires,
    total: q.total,
    currency: q.currency,
  }, 201);
});

publicRoutes.get("/bookings/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const token = c.req.query("token") || "";
  if (!Number.isFinite(id) || !token) return c.json({ error: "invalid" }, 400);
  const { verifyToken } = await import("../lib/auth");
  const ok = await verifyToken(c.env, `booking:${id}`, token);
  if (!ok) return c.json({ error: "invalid_token" }, 403);
  const b = await c.env.DB.prepare(
    `SELECT b.*, a.slug AS apartment_slug, a.unit_label AS apartment_label
     FROM bookings b
     JOIN apartments a ON a.id = b.apartment_id
     WHERE b.id = ?`
  ).bind(id).first<Booking & { apartment_slug: string; apartment_label: string }>();
  if (!b) return c.json({ error: "not_found" }, 404);
  const remaining = b.status === "pending" && b.hold_expires_at != null
    ? Math.max(0, b.hold_expires_at - Date.now()) : null;
  c.header("Cache-Control", "private, no-store");
  return c.json({
    id: b.id,
    reference: `SL-${String(b.id).padStart(5, "0")}`,
    apartment_slug: b.apartment_slug,
    apartment_label: b.apartment_label,
    checkin: b.checkin,
    checkout: b.checkout,
    status: remaining === 0 ? "expired" : b.status,
    total: b.total_amount,
    currency: b.currency,
    hold_expires_at: b.hold_expires_at,
    hold_remaining_ms: remaining,
  });
});

async function notifyOwnerAndGuest(env: Env, bookingId: number, apt: Apartment, b: {
  id: number;
  guest_name: string;
  guest_email: string;
  guest_phone: string | null;
  guest_lang: string | null;
  checkin: string;
  checkout: string;
  guests_count: number;
  total_amount: number;
  currency: string;
  notes: string | null;
}) {
  const ownerMail = bookingOwnerEmail({ ...b, apartment_slug: apt.slug }, env.SITE_ORIGIN);
  console.log(`booking #${bookingId} notify → owner:${env.OWNER_EMAIL} guest:${b.guest_email}`);
  const ownerRes = await sendEmail(env, [{ email: env.OWNER_EMAIL }], ownerMail.subject, ownerMail.text, ownerMail.html);
  console.log(`booking #${bookingId} owner email:`, ownerRes.ok ? "ok" : ownerRes.error);

  const lookupToken = await signToken(env, `booking:${bookingId}`);
  const lookupUrl = `${env.SITE_ORIGIN}/${b.guest_lang || "en"}/booking/?id=${bookingId}&token=${lookupToken}`;
  const guestMail = bookingGuestEmail({ ...b, apartment_slug: apt.unit_label }, lookupUrl);
  const guestRes = await sendEmail(env, [{ email: b.guest_email, name: b.guest_name }], guestMail.subject, guestMail.text, guestMail.html);
  console.log(`booking #${bookingId} guest email:`, guestRes.ok ? "ok" : guestRes.error);

  await sendWhatsApp(env, `SkiLuxe booking #${bookingId} — ${apt.slug} ${b.checkin}→${b.checkout} ${b.currency} ${(b.total_amount/100).toFixed(0)} — confirm: ${env.SITE_ORIGIN}/admin/`);
}

const YOUTUBE_LIVE_PAGE = "https://www.youtube.com/@gudauriflats/live";

publicRoutes.get("/youtube/live", async (c) => {
  const cacheKey = "youtube:live";
  const cached = await c.env.KV.get(cacheKey, "json") as { live: boolean; videoId?: string } | null;
  if (cached) return c.json(cached);

  try {
    const res = await fetch(YOUTUBE_LIVE_PAGE, {
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    const html = await res.text();
    const isLive = html.includes('"isLiveNow":true');
    const canonical = html.match(
      /rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})"/
    );
    const payload =
      isLive && canonical
        ? { live: true, videoId: canonical[1] }
        : { live: false };
    await c.env.KV.put(cacheKey, JSON.stringify(payload), { expirationTtl: 60 });
    return c.json(payload);
  } catch (e) {
    console.error("youtube live check:", e);
    return c.json({ live: false });
  }
});

function parseJson(s: string): any {
  try { return JSON.parse(s); } catch { return null; }
}

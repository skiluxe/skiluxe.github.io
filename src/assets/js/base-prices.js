// The admin and the booking quote both use the apartment rates in the API.
async function showBasePrices() {
  const prices = document.querySelectorAll("[data-apartment-price]");
  if (!prices.length) return;
  const { apiBase, lang } = window.SKILUXE_CONFIG;
  const response = await fetch(`${apiBase}/api/apartments`, { cache: "no-store" });
  if (!response.ok) return;
  const { apartments } = await response.json();
  const bySlug = new Map(apartments.map((apartment) => [apartment.slug, apartment]));
  for (const price of prices) {
    const apartment = bySlug.get(price.dataset.apartmentPrice);
    if (!apartment || !Number.isInteger(apartment.base_rate) || !/^[a-z]{3}$/i.test(apartment.currency)) continue;
    const money = new Intl.NumberFormat(lang, {
      style: "currency", currency: apartment.currency, minimumFractionDigits: 0, maximumFractionDigits: 2,
    });
    price.querySelector("[data-rate-amount]").textContent = money.format(apartment.base_rate / 100);
    price.hidden = false;
  }
}

showBasePrices().catch(() => {
  // If live prices are unavailable, keep the advertised amounts hidden.
});

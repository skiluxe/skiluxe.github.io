import { fetchStayAvailability, isRangeUnavailable, nextDay, onPropertyDateChange, propertyDate, readStay } from "./stay-availability.js";

const form = document.querySelector(".stay-search__form");
const { checkin, checkout } = form.elements;
const cards = [...document.querySelectorAll("[data-result]")];
const status = document.getElementById("search-status");
const strings = window.SKILUXE_STAY_SEARCH;
const params = new URLSearchParams(location.search);
let edited = false;

checkin.min = propertyDate();
if (params.has("checkin")) checkin.value = params.get("checkin");
if (params.has("checkout")) checkout.value = params.get("checkout");
function updateCheckoutMin() {
  checkout.min = nextDay(checkin.value >= checkin.min ? checkin.value : checkin.min);
}
updateCheckoutMin();

onPropertyDateChange(today => {
  checkin.min = today;
  updateCheckoutMin();
  if (checkin.value && checkin.value < today) {
    edited = true;
    status.textContent = strings.invalid;
    cards.forEach(card => { card.hidden = true; });
  }
});

form.addEventListener("input", () => {
  edited = true;
  updateCheckoutMin();
  status.textContent = "";
  cards.forEach(card => { card.hidden = true; });
});

async function showResults(stay) {
  status.textContent = strings.checking;
  const results = await Promise.allSettled(cards.map(async card => {
    const dates = await fetchStayAvailability(card.dataset.result, stay);
    return !isRangeUnavailable(stay.checkin, stay.checkout, dates);
  }));
  if (edited) return;
  let count = 0;
  for (const [index, result] of results.entries()) {
    if (result.status !== "fulfilled" || !result.value) continue;
    const card = cards[index];
    const link = card.querySelector(".apartment-card__link");
    const url = new URL(link.href);
    url.search = new URLSearchParams(stay);
    link.href = url;
    card.hidden = false;
    count++;
  }
  if (results.some(result => result.status === "rejected")) status.textContent = strings.error;
  else status.textContent = count ? strings.results : strings.empty;
}

if (params.has("checkin") || params.has("checkout")) {
  const stay = readStay(params);
  if (stay) showResults(stay);
  else status.textContent = strings.invalid;
}

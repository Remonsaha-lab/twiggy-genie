import type { Profile } from "@prisma/client";
import { cityCentres, menus } from "./catalog.js";

type Weather = { temp_c: number; condition: "rainy" | "hot" | "cool" | "pleasant" };
const weatherCache = new Map<string, { expires: number; value: Weather | null }>();

function classifyWeather(tempC: number, precipitation: number, code: number): Weather {
  const isRain = precipitation > 0 || (code >= 51 && code <= 67) || (code >= 80 && code <= 99);
  if (isRain) return { temp_c: Math.round(tempC), condition: "rainy" };
  if (tempC >= 32) return { temp_c: Math.round(tempC), condition: "hot" };
  if (tempC <= 20) return { temp_c: Math.round(tempC), condition: "cool" };
  return { temp_c: Math.round(tempC), condition: "pleasant" };
}

async function fetchWeather(profile: Profile): Promise<Weather | null> {
  const key = profile.city.toLowerCase();
  const coords = profile.lat !== null && profile.lng !== null
    ? [profile.lat, profile.lng] as [number, number]
    : cityCentres[key];
  if (!coords) return null;

  const cached = weatherCache.get(key);
  if (profile.lat === null && cached && cached.expires > Date.now()) {
    return cached.value;
  }

  let value: Weather | null = null;
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${coords[0]}&longitude=${coords[1]}&current=temperature_2m,precipitation,weather_code`;
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const data = (await res.json()) as {
        current?: { temperature_2m?: number; precipitation?: number; weather_code?: number };
      };
      if (typeof data.current?.temperature_2m === "number") {
        value = classifyWeather(
          data.current.temperature_2m,
          data.current.precipitation ?? 0,
          data.current.weather_code ?? 0,
        );
      }
    }
  } catch {
    value = null;
  }

  if (profile.lat === null) {
    weatherCache.set(key, { expires: Date.now() + 10 * 60_000, value });
  }
  return value;
}

function getTimeSlot(now = new Date()) {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", hour: "numeric", hour12: false }).format(now),
  ) % 24;
  if (hour >= 6 && hour < 11) {
    return { slot: "breakfast", label: "Breakfast picks", cuisines: ["South Indian", "Healthy"], preferFast: false };
  }
  if (hour >= 11 && hour < 15) {
    return { slot: "lunch", label: "Lunch picks", cuisines: ["Biryani", "North Indian", "Healthy", "South Indian"], preferFast: false };
  }
  if (hour >= 15 && hour < 19) {
    return { slot: "evening snacks", label: "Evening snack picks", cuisines: ["Street Food", "Desserts", "Chinese"], preferFast: false };
  }
  if (hour >= 19 && hour < 23) {
    return { slot: "dinner", label: "Dinner picks", cuisines: ["North Indian", "Biryani", "Chinese", "Seafood"], preferFast: false };
  }
  return { slot: "late-night bites", label: "Late-night quick bites", cuisines: ["Street Food", "Chinese", "Biryani"], preferFast: true };
}

export async function getContextSuggestions(profile: Profile) {
  const [{ slot, label, cuisines, preferFast }, weather, restaurants] = await Promise.all([
    Promise.resolve(getTimeSlot()),
    fetchWeather(profile),
    menus(profile, {}),
  ]);

  const preferredCuisines = new Set(cuisines.map(c => c.toLowerCase()));
  if (weather?.condition === "rainy") {
    preferredCuisines.add("street food");
    preferredCuisines.add("chinese");
  } else if (weather?.condition === "hot") {
    preferredCuisines.add("healthy");
    preferredCuisines.add("desserts");
  } else if (weather?.condition === "cool") {
    preferredCuisines.add("north indian");
    preferredCuisines.add("biryani");
  }

  const candidates = restaurants.flatMap(r =>
    r.dishes.map(d => {
      let score = d.rating * 2 + r.rating * 0.5;
      if (preferredCuisines.has(r.cuisine.toLowerCase())) score += 2.5;
      if (preferFast && d.eta_minutes <= 30) score += 2;
      if (weather?.condition === "rainy" && d.spice_level >= 3) score += 2;
      if (weather?.condition === "hot" && d.spice_level <= 2) score += 2;
      if (weather?.condition === "cool" && d.spice_level >= 2) score += 1.2;
      return {
        dish_id: d.dish_id,
        name: d.name,
        price: d.price,
        spice_level: d.spice_level,
        eta_minutes: d.eta_minutes,
        restaurant_id: r.restaurant_id,
        restaurant_name: r.name,
        cuisine: r.cuisine,
        score,
      };
    }),
  );

  // Pick up to 4 diverse dishes (at most one per restaurant).
  candidates.sort((a, b) => b.score - a.score || a.eta_minutes - b.eta_minutes || a.price - b.price);
  const picked: typeof candidates = [];
  const usedRestaurants = new Set<string>();
  for (const item of candidates) {
    if (usedRestaurants.has(item.restaurant_id)) continue;
    usedRestaurants.add(item.restaurant_id);
    picked.push(item);
    if (picked.length === 4) break;
  }

  let headline = `${label} in ${profile.city}`;
  let reason = `Curated for ${slot} and your saved preferences.`;
  if (weather?.condition === "rainy") {
    headline = `Rainy ${slot} in ${profile.city} (${weather.temp_c}°C)`;
    reason = "Warm, spicy comfort dishes for the rain.";
  } else if (weather?.condition === "hot") {
    headline = `Warm ${slot} in ${profile.city} (${weather.temp_c}°C)`;
    reason = "Lighter, milder picks to beat the heat.";
  } else if (weather?.condition === "cool") {
    headline = `Cool ${slot} in ${profile.city} (${weather.temp_c}°C)`;
    reason = "Hearty, comforting dishes for cooler weather.";
  } else if (weather?.condition === "pleasant") {
    headline = `${label} in ${profile.city} (${weather.temp_c}°C)`;
    reason = `Pleasant weather — top ${slot} matches for your profile.`;
  }

  return {
    time_slot: slot,
    city: profile.city,
    weather,
    headline,
    reason,
    dishes: picked.map(({ score: _score, ...dish }) => dish),
  };
}

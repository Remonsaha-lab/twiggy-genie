import type { Diet, Profile, VegType } from "@prisma/client";
import { z } from "zod";
import { allergens, diet, normalizeAllergens, rupees } from "../auth/eval.js";
import { db } from "../db.js";

export const filters = {
  diet: diet.optional().describe("Additional diet restriction for this request"),
  allergens: allergens.optional().describe("Additional allergens to exclude"),
  max_price: rupees.optional().describe("Maximum dish price in rupees (inclusive)"),
  max_eta_minutes: z.number().int().nonnegative().optional(),
  min_spice_level: z.number().int().min(0).max(5).optional(),
};
const filterSchema = z.object(filters);
type Filters = z.infer<typeof filterSchema>;

export const cityCentres: Record<string, [number, number]> = {
  bengaluru: [12.9716, 77.5946], mumbai: [19.076, 72.8777],
  delhi: [28.6139, 77.209], hyderabad: [17.385, 78.4867],
  chennai: [13.0827, 80.2707], pune: [18.5204, 73.8567],
};
export function travelMinutes(profile: Profile, lat: number, lng: number) {
  const [a, b] = profile.lat !== null && profile.lng !== null
    ? [profile.lat, profile.lng] : cityCentres[profile.city.toLowerCase()];
  const rad = Math.PI / 180;
  const h = Math.sin((lat-a)*rad/2)**2 +
    Math.cos(a*rad)*Math.cos(lat*rad)*Math.sin((lng-b)*rad/2)**2;
  return Math.ceil(2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h))) / 20 * 60);
}

export const typesByDiet: Record<Diet, VegType[]> = {
  veg: ["veg"], jain: ["veg"], eggetarian: ["veg", "egg"], nonveg: ["veg", "egg", "nonveg"],
};

export const restaurantFields = {
  restaurant_id: z.string(), name: z.string(), city: z.string(), cuisine: z.string(), rating: z.number(),
};
export const dishSchema = z.object({
  dish_id: z.string(), name: z.string(), price: z.number(), veg_type: z.enum(["veg","egg","nonveg"]),
  jain_friendly: z.boolean(), allergens: z.array(z.string()), spice_level: z.number(),
  rating: z.number(), prep_minutes: z.number(), eta_minutes: z.number(),
});

function loadCity(city: string) {
  return db.restaurant.findMany({
    where: { city: { equals: city, mode: "insensitive" }, isOpen: true },
    select: {
      id: true, name: true, city: true, cuisine: true, rating: true, lat: true, lng: true,
      dishes: {
        orderBy: [{ rating: "desc" }, { pricePaise: "asc" }, { id: "asc" }],
      },
    },
    orderBy: [{ rating: "desc" }, { id: "asc" }],
  });
}

// Share only catalogue rows. Apply each user's restrictions and location on every read.
const cache = new Map<string, { expires: number; rows: ReturnType<typeof loadCity> }>();
function cityCatalogue(city: string) {
  const key = city.toLowerCase();
  if (!Object.hasOwn(cityCentres, key)) return [];
  const entry = cache.get(key);
  if (entry && entry.expires > Date.now()) return entry.rows;
  const rows = loadCity(city);
  cache.set(key, { expires: Date.now() + 10_000, rows });
  rows.catch(() => {
    if (cache.get(key)?.rows === rows) cache.delete(key);
  });
  return rows;
}

export async function menus(profile: Profile, input: Filters & {
  quantity?: number; dish_query?: string; restaurant_id?: string; cuisine?: string; min_rating?: number; query?: string;
}) {
  const allowed = typesByDiet[profile.diet].filter(t => !input.diet || typesByDiet[input.diet].includes(t));
  const maxPrice = Math.min(Math.floor((profile.defaultBudgetPaise ?? Infinity) / (input.quantity ?? 1)),
    input.max_price === undefined ? Infinity : Math.round(input.max_price * 100));
  const excluded = normalizeAllergens([...profile.allergens, ...input.allergens ?? []]);
  const restaurants = await cityCatalogue(profile.city);
  const rows = restaurants.filter(r =>
    (!input.restaurant_id || r.id === input.restaurant_id) &&
    (!input.cuisine || r.cuisine.toLowerCase() === input.cuisine.toLowerCase()) &&
    r.rating >= (input.min_rating ?? 0) &&
    (!input.query || r.name.toLowerCase().includes(input.query.toLowerCase()))
  );
  const jain = profile.diet === "jain" || input.diet === "jain";
  const dishQuery = input.dish_query?.toLowerCase().replace(/\s+/g, " ");
  return rows.map(r => {
    const travel = travelMinutes(profile, r.lat, r.lng);
    return {
      restaurant_id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, rating: r.rating,
      dishes: r.dishes.filter(d =>
        allowed.includes(d.vegType) && (!jain || d.jainFriendly) &&
        !d.allergens.some(a => excluded.includes(a)) && d.pricePaise <= maxPrice &&
        d.spiceLevel >= (input.min_spice_level ?? 0) &&
        (!dishQuery || d.name.toLowerCase().includes(dishQuery))
      ).map(d => ({
        dish_id: d.id, name: d.name, price: d.pricePaise / 100, veg_type: d.vegType,
        jain_friendly: d.jainFriendly, allergens: d.allergens, spice_level: d.spiceLevel,
        rating: d.rating, prep_minutes: d.prepMinutes, eta_minutes: d.prepMinutes + travel,
      })).filter(d => d.eta_minutes <= (input.max_eta_minutes ?? Infinity)),
    };
  });
}

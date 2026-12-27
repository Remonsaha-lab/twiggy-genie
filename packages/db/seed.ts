import "dotenv/config";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";

const db = new PrismaClient();
const datasetDir = process.env.DATASET_DIR ?? fileURLToPath(
  new URL("../../1797832421911-twiggy_genie_v1/twiggy_genie_v1/", import.meta.url)
);

const restaurantSchema = z.object({
  id: z.string(), name: z.string(), city: z.string(), cuisine: z.string(),
  description: z.string(), lat: z.number(), lng: z.number(), rating: z.number(),
  open_hours: z.string(), is_open: z.boolean(), price_band: z.number().int(),
}).transform(({ open_hours, is_open, price_band, ...rest }) => ({
  ...rest, openHours: open_hours, isOpen: is_open, priceBand: price_band,
}));

const dishSchema = z.object({
  id: z.string(), restaurant_id: z.string(), name: z.string(),
  veg_type: z.enum(["veg", "egg", "nonveg"]), jain_friendly: z.boolean(),
  spice_level: z.number().int(), allergens: z.array(z.string()),
  price: z.number().nonnegative(), prep_minutes: z.number().int(), rating: z.number(),
}).transform(({ restaurant_id, veg_type, jain_friendly, spice_level, price, prep_minutes, ...rest }) => ({
  ...rest, restaurantId: restaurant_id, vegType: veg_type, jainFriendly: jain_friendly,
  spiceLevel: spice_level, pricePaise: Math.round(price * 100), prepMinutes: prep_minutes,
}));

async function readRows<T>(filename: string, schema: z.ZodType<T>) {
  const content = await readFile(resolve(datasetDir, filename), "utf8");
  return z.array(schema).parse(JSON.parse(content));
}

async function main() {
  const restaurants = await readRows("restaurants.json", restaurantSchema);
  const dishes = await readRows("dishes.json", dishSchema);
  const restaurantIds = new Set(restaurants.map(row => row.id));
  const dishIds = new Set(dishes.map(row => row.id));
  assert.equal(restaurants.length, 120);
  assert.equal(dishes.length, 3000);
  assert.equal(restaurantIds.size, restaurants.length, "Duplicate restaurant ID");
  assert.equal(dishIds.size, dishes.length, "Duplicate dish ID");
  assert.ok(dishes.every(dish => restaurantIds.has(dish.restaurantId)), "Unknown restaurant ID");

  await db.$transaction(async tx => {
    if (await tx.restaurant.count() === 0) {
      await tx.restaurant.createMany({data:restaurants});
      await tx.dish.createMany({data:dishes});
    } else {
      for (const row of restaurants) {
        await tx.restaurant.upsert({ where: { id: row.id }, create: row, update: row });
      }
      for (const row of dishes) {
        await tx.dish.upsert({ where: { id: row.id }, create: row, update: row });
      }
    }
    const savedRestaurants = await tx.restaurant.findMany({ where: { id: { in: [...restaurantIds] } }, orderBy: { id: "asc" } });
    const savedDishes = await tx.dish.findMany({ where: { id: { in: [...dishIds] } }, orderBy: { id: "asc" } });
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    assert.deepEqual(savedRestaurants, restaurants.sort(byId));
    assert.deepEqual(savedDishes, dishes.sort(byId));
  }, { timeout: 180_000 });

  console.log(`Verified ${restaurants.length} restaurants, ${dishes.length} dishes, ${new Set(restaurants.map(r => r.city)).size} cities.`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => db.$disconnect());

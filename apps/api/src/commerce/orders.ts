import { OrderStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import { normalizeAllergens } from "../auth/eval.js";
import { db } from "../db.js";
import { typesByDiet } from "./catalog.js";
import { CartRejection } from "./cart.js";

export const orderIdInput = z.strictObject({ order_id: z.string().uuid() });
export const trackingOutput = z.object({
  order_id: z.string().uuid(),
  status: z.nativeEnum(OrderStatus),
  events: z.array(z.object({ status: z.nativeEnum(OrderStatus), timestamp: z.string().datetime() })),
});

async function readOrder(tx: Prisma.TransactionClient, userId: string, id: string) {
  const order = await tx.order.findFirst({
    where: { id, userId },
    select: { id: true, status: true, events: {
      orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { status: true, createdAt: true },
    } },
  });
  if (!order) throw new CartRejection("Order not found.");
  return { order_id: order.id, status: order.status, events: order.events.map(event => ({
    status: event.status, timestamp: event.createdAt.toISOString(),
  })) };
}

async function advanceHostedOrder(
  tx: Prisma.TransactionClient,
  userId: string,
  id: string,
  lock = true,
) {
  if (!process.env.VERCEL) return;
  if (lock) {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id=${id}::uuid AND "userId"=${userId}::uuid FOR UPDATE`;
  }
  const order = await tx.order.findFirst({ where: { id, userId }, select: { createdAt: true, status: true } });
  if (!order) return;
  let status = order.status;
  for (const [i, [from, to]] of stages.entries()) {
    const due = new Date(order.createdAt.getTime() + 10000 * (i + 1));
    if (status !== from || due.getTime() > Date.now()) continue;
    await tx.order.update({ where: { id }, data: { status: to } });
    await tx.orderEvent.create({ data: { orderId: id, status: to, createdAt: due } });
    status = to;
  }
}

export async function listOrders(userId: string) {
  const format = (orders: Array<{ id: string; status: OrderStatus; createdAt: Date; totalPaise: number }>) =>
    orders.map(({ totalPaise, ...order }) => ({ ...order, total: totalPaise / 100 }));
  if (!process.env.VERCEL) {
    const orders = await db.order.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: { id: true, status: true, createdAt: true, totalPaise: true },
    });
    return format(orders);
  }
  return db.$transaction(async tx => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Order"
      WHERE "userId" = ${userId}::uuid
        AND status::text IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY')
      ORDER BY id FOR UPDATE
    `;
    for (const row of rows) {
      await advanceHostedOrder(tx, userId, row.id, false);
    }
    const orders = await tx.order.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: { id: true, status: true, createdAt: true, totalPaise: true },
    });
    return format(orders);
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  });
}

export async function getUsuals(userId: string) {
  const profile = await db.profile.findUnique({ where: { userId } });
  if (!profile) {
    return { total_orders: 0, top_restaurant: null, top_dishes: [], last_order: null };
  }
  const orders = await db.order.findMany({
    where: { userId, status: { not: "CANCELLED" } },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      createdAt: true,
      items: {
        select: {
          quantity: true,
          dish: {
            select: {
              id: true,
              name: true,
              vegType: true,
              jainFriendly: true,
              allergens: true,
              pricePaise: true,
              rating: true,
              restaurantId: true,
              restaurant: { select: { id: true, name: true, cuisine: true, city: true, isOpen: true } },
            },
          },
        },
      },
    },
  });

  if (!orders.length) {
    return { total_orders: 0, top_restaurant: null, top_dishes: [], last_order: null };
  }

  const allowedTypes = typesByDiet[profile.diet];
  const excluded = new Set(normalizeAllergens(profile.allergens));
  const budgetPaise = profile.defaultBudgetPaise ?? Infinity;
  const eligible = (d: (typeof orders)[number]["items"][number]["dish"]) =>
    d.restaurant.isOpen &&
    d.restaurant.city.toLowerCase() === profile.city.toLowerCase() &&
    allowedTypes.includes(d.vegType) &&
    (profile.diet !== "jain" || d.jainFriendly) &&
    !d.allergens.some(a => excluded.has(a)) &&
    d.pricePaise <= budgetPaise;

  const dishStats = new Map<string, {
    dish_id: string; name: string; restaurant_id: string; restaurant_name: string;
    price: number; rating: number; order_count: number; last_at: number;
  }>();
  const restStats = new Map<string, {
    restaurant_id: string; name: string; cuisine: string; order_count: number; last_at: number;
  }>();

  for (const order of orders) {
    const seenRestaurants = new Set<string>();
    const ts = order.createdAt.getTime();
    for (const item of order.items) {
      const d = item.dish;
      if (!eligible(d)) continue;
      const prev = dishStats.get(d.id);
      if (prev) {
        prev.order_count += 1;
        if (ts > prev.last_at) prev.last_at = ts;
      } else {
        dishStats.set(d.id, {
          dish_id: d.id,
          name: d.name,
          restaurant_id: d.restaurantId,
          restaurant_name: d.restaurant.name,
          price: d.pricePaise / 100,
          rating: d.rating,
          order_count: 1,
          last_at: ts,
        });
      }
      if (!seenRestaurants.has(d.restaurantId)) {
        seenRestaurants.add(d.restaurantId);
        const rPrev = restStats.get(d.restaurantId);
        if (rPrev) {
          rPrev.order_count += 1;
          if (ts > rPrev.last_at) rPrev.last_at = ts;
        } else {
          restStats.set(d.restaurantId, {
            restaurant_id: d.restaurantId,
            name: d.restaurant.name,
            cuisine: d.restaurant.cuisine,
            order_count: 1,
            last_at: ts,
          });
        }
      }
    }
  }

  const topDishes = [...dishStats.values()]
    .sort((a, b) => b.order_count - a.order_count || b.last_at - a.last_at || b.rating - a.rating)
    .slice(0, 3)
    .map(({ last_at: _lastAt, rating: _rating, ...rest }) => rest);

  const topRestEntry = [...restStats.values()]
    .sort((a, b) => b.order_count - a.order_count || b.last_at - a.last_at)[0];
  const topRestaurant = topRestEntry
    ? { restaurant_id: topRestEntry.restaurant_id, name: topRestEntry.name, cuisine: topRestEntry.cuisine, order_count: topRestEntry.order_count }
    : null;

  const latest = orders[0];
  const latestItems = latest.items
    .filter(item => eligible(item.dish))
    .map(item => ({
      dish_id: item.dish.id,
      name: item.dish.name,
      quantity: item.quantity,
      restaurant_id: item.dish.restaurantId,
      restaurant_name: item.dish.restaurant.name,
      price: item.dish.pricePaise / 100,
    }));

  return {
    total_orders: orders.length,
    top_restaurant: topRestaurant,
    top_dishes: topDishes,
    last_order: latestItems.length
      ? { order_id: latest.id, created_at: latest.createdAt.toISOString(), items: latestItems }
      : null,
  };
}

export function trackOrder(userId: string, id: string) {
  return db.$transaction(async tx => {
    await advanceHostedOrder(tx, userId, id);
    return readOrder(tx, userId, id);
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  });
}

export function cancelOrder(userId: string, id: string) {
  return db.$transaction(async tx => {
    await advanceHostedOrder(tx, userId, id);
    const changed = await tx.order.updateMany({
      where: { id, userId, status: { in: ["PLACED", "ACCEPTED"] } }, data: { status: "CANCELLED" },
    });
    if (changed.count) {
      await tx.orderEvent.create({ data: { orderId: id, status: "CANCELLED" } });
    }
    const order = await readOrder(tx, userId, id);
    if (order.status !== "CANCELLED") throw new CartRejection("Cancellation closes when preparation begins.");
    return order;
  });
}

const stages = [
  ["PLACED", "ACCEPTED"], ["ACCEPTED", "PREPARING"],
  ["PREPARING", "OUT_FOR_DELIVERY"], ["OUT_FOR_DELIVERY", "DELIVERED"],
] as const;

export function startOrderSimulator() {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const cutoff = new Date(Date.now() - 10_000);
      for (const [from, to] of stages) {
        await db.$transaction(async tx => {
          const changed = await tx.order.updateManyAndReturn({
            where: { status: from, createdAt: { lte: cutoff }, events: { none: { createdAt: { gt: cutoff } } } },
            data: { status: to }, select: { id: true },
          });
          if (changed.length) {
            await tx.orderEvent.createMany({ data: changed.map(order => ({ orderId: order.id, status: to })) });
          }
        });
      }
    } catch (error) {
      console.error("Order simulator tick failed", error instanceof Error ? error.name : "unknown error");
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, 1000);
  timer.unref();
  return timer;
}

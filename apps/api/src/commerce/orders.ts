import { OrderStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "../db.js";
import { CartRejection } from "./cart.js";

export const orderIdInput = z.strictObject({ order_id: z.string().uuid() });
export const trackingOutput = z.object({
  order_id: z.string().uuid(),
  status: z.nativeEnum(OrderStatus),
  events: z.array(z.object({ status: z.nativeEnum(OrderStatus), timestamp: z.string().datetime() })),
});

export interface OrdersTx {
  $queryRaw<T = unknown>(query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]): Promise<T>;
  order: {
    findFirst(args: {
      where: { id: string; userId: string };
      select: {
        id: true;
        status: true;
        events: {
          orderBy: Array<{ createdAt: "asc" } | { id: "asc" }>;
          select: { status: true; createdAt: true };
        };
      };
    }): Promise<{
      id: string;
      status: OrderStatus;
      events: Array<{ status: OrderStatus; createdAt: Date }>;
    } | null>;
    findFirst(args: {
      where: { id: string; userId: string };
      select: { createdAt: true; status: true };
    }): Promise<{ createdAt: Date; status: OrderStatus } | null>;
    findMany(args: {
      where: { userId: string };
      orderBy: { createdAt: "desc" };
      select: { id: true; status: true; createdAt: true; totalPaise: true };
    }): Promise<Array<{ id: string; status: OrderStatus; createdAt: Date; totalPaise: number }>>;
    update(args: { where: { id: string }; data: { status: OrderStatus } }): Promise<unknown>;
    updateMany(args: {
      where: { id: string; userId: string; status: { in: OrderStatus[] } };
      data: { status: OrderStatus };
    }): Promise<{ count: number }>;
  };
  orderEvent: {
    create(args: {
      data: { orderId: string; status: OrderStatus; createdAt?: Date };
    }): Promise<unknown>;
  };
}

export interface OrdersDb {
  order: Pick<OrdersTx["order"], "findMany">;
  $transaction<R>(
    fn: (tx: OrdersTx) => Promise<R>,
    options?: { isolationLevel?: Prisma.TransactionIsolationLevel },
  ): Promise<R>;
}

async function readOrder(tx: OrdersTx, userId: string, id: string) {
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
  tx: OrdersTx,
  userId: string,
  id: string,
  now: () => Date = () => new Date(),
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
    if (status !== from || due.getTime() > now().getTime()) continue;
    await tx.order.update({ where: { id }, data: { status: to } });
    await tx.orderEvent.create({ data: { orderId: id, status: to, createdAt: due } });
    status = to;
  }
}

export async function listOrders(userId: string, client: OrdersDb = db, now: () => Date = () => new Date()) {
  const format = (orders: Array<{ id: string; status: OrderStatus; createdAt: Date; totalPaise: number }>) =>
    orders.map(({ totalPaise, ...order }) => ({ ...order, total: totalPaise / 100 }));
  if (!process.env.VERCEL) {
    const orders = await client.order.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: { id: true, status: true, createdAt: true, totalPaise: true },
    });
    return format(orders);
  }
  return client.$transaction(async tx => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Order"
      WHERE "userId" = ${userId}::uuid
        AND status::text IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY')
      ORDER BY id FOR UPDATE
    `;
    for (const row of rows) {
      await advanceHostedOrder(tx, userId, row.id, now, false);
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

export function trackOrder(
  userId: string,
  id: string,
  client: OrdersDb = db,
  now: () => Date = () => new Date(),
) {
  return client.$transaction(async tx => {
    await advanceHostedOrder(tx, userId, id, now);
    return readOrder(tx, userId, id);
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  });
}

export function cancelOrder(
  userId: string,
  id: string,
  client: OrdersDb = db,
  now: () => Date = () => new Date(),
) {
  return client.$transaction(async tx => {
    await advanceHostedOrder(tx, userId, id, now);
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

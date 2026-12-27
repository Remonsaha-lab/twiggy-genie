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

async function advanceHostedOrder(tx:Prisma.TransactionClient,userId:string,id:string) {
  if(!process.env.VERCEL)return;
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id=${id}::uuid AND "userId"=${userId}::uuid FOR UPDATE`;
  const order=await tx.order.findFirst({where:{id,userId},select:{createdAt:true,status:true}});
  if(!order)return;
  let status=order.status;
  for(const [i,[from,to]] of stages.entries()){
    const due=new Date(order.createdAt.getTime()+10000*(i+1));
    if(status!==from || due.getTime()>Date.now())continue;
    await tx.order.update({where:{id},data:{status:to}});
    await tx.orderEvent.create({data:{orderId:id,status:to,createdAt:due}});
    status=to;
  }
}
export function trackOrder(userId: string, id: string) {
  return db.$transaction(async tx => {
    await advanceHostedOrder(tx,userId,id);
    return readOrder(tx,userId,id);
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  });
}

export function cancelOrder(userId: string, id: string) {
  return db.$transaction(async tx => {
    await advanceHostedOrder(tx,userId,id);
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

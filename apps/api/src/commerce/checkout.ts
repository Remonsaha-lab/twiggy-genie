import { isDeepStrictEqual } from "node:util";
import type { Prisma, Profile } from "@prisma/client";
import { z } from "zod";
import { db } from "../db.js";
import { travelMinutes } from "./catalog.js";
import { cartInclude, cartOutput, CartRejection, lockProfile, snapshot, validateCartLines } from "./cart.js";

const confirmationLifetimeMs = 120_000;
const quoteSchema = cartOutput.extend({
  cart_id: z.string().uuid(),
  eta_minutes: z.number().int(),
  delivery: z.object({ city: z.string(), address: z.string().nullable(), lat: z.number().nullable(), lng: z.number().nullable() }),
  requires_high_value_ack: z.boolean(),
});
export const previewOutput = quoteSchema.extend({ confirmation_id: z.string().uuid(), expires_at: z.string().datetime() });
export const placeInput = z.strictObject({
  confirmation_id: z.string().uuid(),
  high_value_acknowledged: z.boolean().optional().describe("Set only after the user separately approves the displayed total above INR 2000."),
});
export const orderOutput = z.object({
  order_id: z.string().uuid(), status: z.string(), total: z.number(), currency: z.literal("INR"),
});

async function loadQuote(tx: Prisma.TransactionClient, profile: Profile) {
  // Keep the menu prices and restaurant availability stable until the transaction commits.
  await tx.$queryRaw`
    SELECT d.id FROM "Dish" d JOIN "Restaurant" r ON r.id = d."restaurantId"
    JOIN "CartItem" i ON i."dishId" = d.id JOIN "Cart" c ON c.id = i."cartId"
    WHERE c."userId" = ${profile.userId}::uuid AND c.status = 'ACTIVE'
    ORDER BY d.id FOR SHARE OF d, r`;
  const cart = await tx.cart.findFirst({ where: { userId: profile.userId, status: "ACTIVE" }, include: cartInclude });
  if (!cart?.items.length) throw new CartRejection("Your cart is empty.");
  const totalPaise = validateCartLines(profile, cart.constraints, cart.items);
  const eta = Math.max(...cart.items.map(({ dish }) =>
    dish.prepMinutes + travelMinutes(profile, dish.restaurant.lat, dish.restaurant.lng)));
  const quote = {
    ...snapshot(cart), cart_id: cart.id, eta_minutes: eta,
    delivery: { city: profile.city, address: profile.address, lat: profile.lat, lng: profile.lng },
    requires_high_value_ack: totalPaise > 200_000,
  };
  return { cart, totalPaise, quote };
}

export async function previewOrder(userId: string) {
  return db.$transaction(async tx => {
    const profile = await lockProfile(tx, userId);
    const { cart, quote } = await loadQuote(tx, profile);
    const expiresAt = new Date(Date.now() + confirmationLifetimeMs);
    const confirmation = await tx.confirmation.create({
      data: { userId, cartId: cart.id, cartVersion: cart.version, quote, expiresAt },
    });
    return { ...quote, confirmation_id: confirmation.id, expires_at: expiresAt.toISOString() };
  });
}

function receipt(order: { id: string; status: string; totalPaise: number }) {
  return { order_id: order.id, status: order.status, total: order.totalPaise / 100, currency: "INR" as const };
}

export async function placeOrder(userId: string, input: z.infer<typeof placeInput>) {
  return db.$transaction(async tx => {
    const profile = await lockProfile(tx, userId);
    const confirmation = await tx.confirmation.findUnique({
      where: { id_userId: { id: input.confirmation_id, userId } }, include: { order: true },
    });
    if (!confirmation) throw new CartRejection("Invalid confirmation ID.");
    if (confirmation.expiresAt.getTime() <= Date.now()) throw new CartRejection("Confirmation expired. Preview again.");
    if (confirmation.order) return receipt(confirmation.order);

    const { cart, quote, totalPaise } = await loadQuote(tx, profile);
    if (cart.id !== confirmation.cartId || cart.version !== confirmation.cartVersion ||
        !isDeepStrictEqual(confirmation.quote, quote))
      throw new CartRejection("Your cart or quote changed. Preview again.");
    if (quote.requires_high_value_ack && !input.high_value_acknowledged)
      throw new CartRejection("Ask the user to separately approve the total above INR 2000.");
    const now = new Date();
    const claimed = await tx.confirmation.updateMany({
      where: { id: confirmation.id, userId, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    });
    if (!claimed.count) throw new CartRejection("Confirmation unavailable. Preview again.");

    const order = await tx.order.create({ data: {
      userId, confirmationId: confirmation.id, totalPaise, addressSnapshot: quote.delivery,
      items: { create: cart.items.map(({ dish, quantity }) => ({
        dishId: dish.id, nameSnapshot: dish.name, unitPricePaise: dish.pricePaise, quantity,
      })) },
      events: { create: { status: "PLACED" } },
    } });
    await tx.cart.update({ where: { id: cart.id }, data: { status: "CHECKED_OUT" } });
    return receipt(order);
  });
}

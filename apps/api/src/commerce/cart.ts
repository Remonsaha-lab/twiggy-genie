import { Prisma, type Diet, type Profile } from "@prisma/client";
import { z } from "zod";
import { allergens, diet, normalizeAllergens, rupees } from "../auth/eval.js";
import { db } from "../db.js";
import { typesByDiet } from "./catalog.js";

const constraints = z.object({
  diet: diet.optional(), allergens: allergens.optional(), budget: rupees.optional(),
});
export const addInput = z.strictObject({
  dish_id: z.string().regex(/^D\d{4}$/),
  restaurant_id: z.string().regex(/^R\d{3}$/).optional().describe("Require this restaurant for the dish"),
  quantity: z.number().int().positive().max(2147483647).default(1),
  constraints: constraints.strict().optional().describe("Additional order diet, allergens and total budget in INR. These persist for this cart."),
});
export const cartOutput = z.object({
  cart_id: z.string().nullable(), version: z.number().int(), currency: z.literal("INR"),
  items: z.array(z.object({
    dish_id: z.string(), restaurant_id: z.string(), name: z.string(), quantity: z.number().int(),
    unit_price: z.number(), line_total: z.number(),
  })),
  total: z.number(),
});
export class CartRejection extends Error {}

const dishId = z.string().regex(/^D\d{4}$/);
export const editInput = z.strictObject({
  cart_id: z.string().uuid(),
  version: z.number().int().nonnegative(),
  dish_id: dishId,
  edit: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("quantity"), quantity: z.number().int().positive().max(2147483647) }),
    z.strictObject({ action: z.literal("remove") }),
    z.strictObject({ action: z.literal("swap"), replacement_id: dishId }),
    z.strictObject({ action: z.literal("milder") }),
  ]),
});

export const cartInclude = {
  items: { include: { dish: { include: { restaurant: { select: { isOpen: true, city: true, lat: true, lng: true } } } } },
    orderBy: { dishId: "asc" } },
} satisfies Prisma.CartInclude;
export type LoadedCart = Prisma.CartGetPayload<{ include: typeof cartInclude }>;

export function snapshot(cart: LoadedCart | null): z.infer<typeof cartOutput> {
  const lines = cart?.items ?? [];
  return {
    cart_id: cart?.id ?? null, version: cart?.version ?? 0, currency: "INR",
    items: lines.map(({ dish, quantity }) => ({
      dish_id: dish.id, restaurant_id: dish.restaurantId, name: dish.name, quantity,
      unit_price: dish.pricePaise / 100, line_total: dish.pricePaise * quantity / 100,
    })),
    total: lines.reduce((sum, line) => sum + line.quantity * line.dish.pricePaise, 0) / 100,
  };
}

export async function viewCart(userId: string) {
  const cart = await db.$transaction(tx => tx.cart.findFirst({
    where: { userId, status: "ACTIVE" }, include: cartInclude,
  }), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  return snapshot(cart);
}

const diets: Diet[] = ["jain", "veg", "eggetarian", "nonveg"];
function stricterDiet(a: Diet, b: Diet) {
  return diets.indexOf(a) < diets.indexOf(b) ? a : b;
}

export async function lockProfile(tx: Prisma.TransactionClient, userId: string) {
    // The profile exists before the first cart. Lock it before reading the running total.
    await tx.$queryRaw`SELECT "userId" FROM "Profile" WHERE "userId" = ${userId}::uuid FOR UPDATE`;
    return tx.profile.findUniqueOrThrow({ where: { userId } });
}

export function validateCartLines(profile: Profile, policyJson: unknown,
  lines: Pick<LoadedCart["items"][number], "dish" | "quantity">[]) {
    const policy = constraints.parse(policyJson);
    const activeDiet = stricterDiet(profile.diet, policy.diet ?? "nonveg");
    const excluded = new Set(normalizeAllergens([...profile.allergens, ...(policy.allergens ?? [])]));
    const budgetPaise = Math.min(profile.defaultBudgetPaise ?? Infinity, Math.round((policy.budget ?? Infinity) * 100));
    let total = 0;
    for (const line of lines) {
      const item = line.dish;
      if (!item.restaurant.isOpen || item.restaurant.city.toLowerCase() !== profile.city.toLowerCase())
        throw new CartRejection("Restaurant unavailable in your city.");
      if (!typesByDiet[activeDiet].includes(item.vegType) || (activeDiet === "jain" && !item.jainFriendly))
        throw new CartRejection("Dish conflicts with your diet.");
      if (item.allergens.some(allergen => excluded.has(allergen)))
        throw new CartRejection("Dish contains an excluded allergen.");
      total += item.pricePaise * line.quantity;
    }
    if (total > budgetPaise) throw new CartRejection("Cart total exceeds your budget.");
    return total;
}

export async function editCart(userId: string, input: z.infer<typeof editInput>) {
  return db.$transaction(async tx => {
    const profile = await lockProfile(tx, userId);
    const cart = await tx.cart.findFirst({
      where: { id: input.cart_id, userId, status: "ACTIVE", version: input.version },
      include: cartInclude,
    });
    if (!cart) throw new CartRejection("Cart changed. Check your cart and try again.");
    const source = cart.items.find(line => line.dishId === input.dish_id);
    if (!source) throw new CartRejection("That dish is not in your cart.");
    const remaining = cart.items.filter(line => line !== source);
    const { edit } = input;
    let replacement: { dish: typeof source.dish; quantity: number } | undefined;
    if (edit.action === "quantity") {
      replacement = { dish: source.dish, quantity: edit.quantity };
    } else if (edit.action === "swap" || edit.action === "milder") {
      const choices = await tx.dish.findMany({
        where: edit.action === "swap" ? { id: edit.replacement_id } : {
          restaurantId: source.dish.restaurantId, spiceLevel: { lt: source.dish.spiceLevel },
        },
        include: cartInclude.items.include.dish.include,
        orderBy: [{ rating: "desc" }, { pricePaise: "asc" }, { id: "asc" }],
      });
      for (const dish of choices) {
        if (dish.id === source.dishId) throw new CartRejection("Choose a different dish.");
        const existing = remaining.find(line => line.dishId === dish.id);
        const quantity = source.quantity + (existing?.quantity ?? 0);
        try {
          validateCartLines(profile, cart.constraints, [
            ...remaining.filter(line => line !== existing), { dish, quantity },
          ]);
          replacement = { dish, quantity };
          break;
        } catch (error) {
          if (!(error instanceof CartRejection) || edit.action === "swap") throw error;
        }
      }
      if (!replacement) throw new CartRejection(edit.action === "milder"
        ? "No milder dish at this restaurant fits your cart. Would you like another restaurant?"
        : "Replacement dish not found.");
    }
    if (replacement && replacement.quantity > 2147483647) throw new CartRejection("Quantity exceeds the supported range.");
    if (edit.action === "quantity") validateCartLines(profile, cart.constraints, [...remaining, replacement!]);
    const cartId = cart.id;
    await tx.cartItem.delete({ where: { cartId_dishId: { cartId, dishId: source.dishId } } });
    if (replacement) {
      const { dish, quantity } = replacement;
      await tx.cartItem.upsert({
        where: { cartId_dishId: { cartId, dishId: dish.id } },
        create: { cartId, dishId: dish.id, quantity },
        update: { quantity },
      });
    }
    return snapshot(await tx.cart.update({
      where: { id: cartId },
      data: { version: { increment: 1 }, ...(!remaining.length && !replacement ? { constraints: {} } : {}) },
      include: cartInclude,
    }));
  });
}

export async function addToCart(userId: Profile["userId"], input: z.infer<typeof addInput>) {
  return db.$transaction(async tx => {
    const profile = await lockProfile(tx, userId);
    const cart = await tx.cart.findFirst({ where: { userId, status: "ACTIVE" }, include: cartInclude });
    const saved = constraints.parse(cart?.constraints ?? {});
    const extra = input.constraints ?? {};
    const orderDiet = stricterDiet(saved.diet ?? "nonveg", extra.diet ?? "nonveg");
    const orderAllergens = normalizeAllergens([...(saved.allergens ?? []), ...(extra.allergens ?? [])]);
    if (orderAllergens.length > 32) throw new CartRejection("Too many distinct order allergens.");
    const orderBudget = Math.min(saved.budget ?? Infinity, extra.budget ?? Infinity);
    const dish = await tx.dish.findUnique({ where: { id: input.dish_id },
      include: { restaurant: { select: { isOpen: true, city: true, lat: true, lng: true } } },
    });
    if (!dish) throw new CartRejection("Dish not found.");
    if (input.restaurant_id && dish.restaurantId !== input.restaurant_id)
      throw new CartRejection("This dish belongs to a different restaurant.");
    const lines = [...(cart?.items ?? []), { dish, quantity: input.quantity }];
    const policy = { diet: orderDiet, allergens: orderAllergens,
      ...(Number.isFinite(orderBudget) ? { budget: orderBudget } : {}) };
    validateCartLines(profile, policy, lines);
    const previous = cart?.items.find(line => line.dishId === dish.id)?.quantity ?? 0;
    if (previous + input.quantity > 2147483647) throw new CartRejection("Quantity exceeds the supported range.");
    const updated = cart
      ? await tx.cart.update({ where: { id: cart.id }, data: { version: { increment: 1 }, constraints: policy } })
      : await tx.cart.create({ data: { userId, version: 1, constraints: policy } });
    await tx.cartItem.upsert({
      where: { cartId_dishId: { cartId: updated.id, dishId: dish.id } },
      create: { cartId: updated.id, dishId: dish.id, quantity: input.quantity },
      update: { quantity: { increment: input.quantity } },
    });
    return snapshot(await tx.cart.findUniqueOrThrow({ where: { id: updated.id }, include: cartInclude }));
  });
}

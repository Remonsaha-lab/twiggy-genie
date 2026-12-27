import { cancelOrder, orderIdInput, trackingOutput, trackOrder } from "../commerce/orders.js";
import { orderOutput, placeInput, placeOrder, previewOrder, previewOutput } from "../commerce/checkout.js";
import { addInput, addToCart, cartOutput, CartRejection, editCart, editInput, viewCart } from "../commerce/cart.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Profile } from "@prisma/client";
import { z } from "zod";
import { dishSchema, filters, menus, restaurantFields } from "../commerce/catalog.js";

function result<T extends Record<string, unknown>>(data: T) {
  return { structuredContent: data, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

async function commerceResult<T extends Record<string, unknown>>(action: () => Promise<T>) {
  try {
    return result(await action());
  } catch (error) {
    if (!(error instanceof CartRejection)) throw error;
    return { isError: true, content: [{ type: "text" as const, text: error.message }] };
  }
}

export function catalogueServer(profile: Profile) {
  const server = new McpServer({ name: "twiggy-genie", version: "0.1.0" });
  server.registerTool("search_restaurants", {
    description: "Find open restaurants in your profile city with matching dishes. Prices are INR; ETA includes prep and estimated travel. Results respect your diet, allergens and budget.",
    inputSchema: z.strictObject({
      ...filters, dish_query: z.string().trim().min(1).max(100).optional().describe("Dish name substring"),
      quantity: z.number().int().positive().max(2147483647).optional().describe("Filter dishes by affordability for this many servings within the saved budget"),
      cuisine: z.string().trim().min(1).max(100).optional(),
      query: z.string().trim().min(1).max(100).optional().describe("Restaurant name substring"),
      min_rating: z.number().min(0).max(5).optional().describe("Minimum restaurant rating"),
      limit: z.number().int().min(1).max(30).default(6), offset: z.number().int().nonnegative().default(0),
    }),
    outputSchema: z.object({ total: z.number(), budget: z.number().nullable(), restaurants: z.array(z.object({
      ...restaurantFields, matching_dish_count: z.number(), top_dish: dishSchema, top_dishes: z.array(dishSchema).max(3),
    })) }),
    annotations: { readOnlyHint: true },
  }, async input => {
    const matches = (await menus(profile, input)).filter(r => r.dishes.length);
    return result({
      total: matches.length,
      budget: profile.defaultBudgetPaise === null ? null : profile.defaultBudgetPaise / 100,
      restaurants: matches.slice(input.offset, input.offset + input.limit).map(({ dishes, ...r }) => ({
        ...r, matching_dish_count: dishes.length, top_dish: dishes[0], top_dishes: dishes.slice(0, 3),
      })),
    });
  });

  server.registerTool("browse_catalog", {
    description: "Browse open restaurants or all eligible dishes in your city, with profile filters and pagination.",
    inputSchema: z.strictObject({
      kind: z.enum(["restaurants","dishes"]),
      restaurant_id: z.string().regex(/^R\d{3}$/).optional(),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(30).default(8),
    }),
    outputSchema: z.object({
      total: z.number().int(), offset: z.number().int(),
      restaurants: z.array(z.object({...restaurantFields, matching_dish_count:z.number().int()})),
      dishes: z.array(dishSchema.extend({restaurant_name:z.string()})),
    }),
    annotations: {readOnlyHint:true},
  }, async ({kind, restaurant_id, offset, limit}) => {
    const rows = await menus(profile, {restaurant_id});
    const restaurants = kind === "restaurants" ? rows.map(({dishes,...restaurant}) => ({
      ...restaurant, matching_dish_count:dishes.length,
    })) : [];
    const dishes = kind === "dishes" ? rows.flatMap(row => row.dishes.map(dish => ({
      ...dish, restaurant_name:row.name,
    }))) : [];
    return result({
      total:restaurants.length + dishes.length, offset,
      restaurants:restaurants.slice(offset,offset+limit), dishes:dishes.slice(offset,offset+limit),
    });
  });

  server.registerTool("get_menu", {
    description: "Read the eligible menu for an open restaurant in your city by its dataset ID. Each dish includes its price in INR and estimated delivery minutes.",
    inputSchema: z.strictObject({ restaurant_id: z.string().regex(/^R\d{3}$/), ...filters,
      query: z.string().trim().min(1).max(100).optional().describe("Dish name substring"),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    outputSchema: z.object({ ...restaurantFields, dishes: z.array(dishSchema), matching_dish_count: z.number() }),
    annotations: { readOnlyHint: true },
  }, async input => {
    const [menu] = await menus(profile, { ...input, query: undefined, dish_query: input.query });
    if (!menu) return { isError: true, content: [{ type: "text", text: "Restaurant unavailable in your city." }] };
    return result({ ...menu, matching_dish_count: menu.dishes.length, dishes: menu.dishes.slice(0, input.limit) });
  });
  server.registerTool("view_cart", {
    description: "View your active cart, item quantities, version, and total in INR.",
    inputSchema: z.strictObject({}), outputSchema: cartOutput,
    annotations: { readOnlyHint: true },
  }, async () => result(await viewCart(profile.userId)));

  server.registerTool("add_to_cart", {
    description: "Add a positive quantity of a dish to your cart. Repeated calls increase quantity. Enforces diet, allergens and total budget. Returns the updated cart.",
    inputSchema: addInput, outputSchema: cartOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, input => commerceResult(() => addToCart(profile.userId, input)));

  server.registerTool("edit_cart", {
    description: "Use cart_id and version from view_cart to set a line quantity, remove it, swap it for a dish ID, or choose a milder dish at the same restaurant. Preview the new cart before approval.",
    inputSchema: editInput, outputSchema: cartOutput,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  }, input => commerceResult(() => editCart(profile.userId, input)));

  server.registerTool("preview_order", {
    description: "Preview the current cart, total, delivery estimate and expiry. Show the preview and wait for explicit user approval before placing.",
    inputSchema: z.strictObject({}), outputSchema: previewOutput,
  }, () => commerceResult(() => previewOrder(profile.userId)));

  server.registerTool("place_order", {
    description: "After explicit user approval, place the displayed order using its confirmation ID. Above INR 2000 ask again for high-value approval.",
    inputSchema: placeInput, outputSchema: orderOutput,
    annotations: { readOnlyHint: false, idempotentHint: true },
  }, input => commerceResult(() => placeOrder(profile.userId, input)));
  server.registerTool("track_order", {
    description: "Track your own order and its timestamped status history.",
    inputSchema: orderIdInput, outputSchema: trackingOutput, annotations: { readOnlyHint: true },
  }, input => commerceResult(() => trackOrder(profile.userId, input.order_id)));

  server.registerTool("cancel_order", {
    description: "Cancel your own order while PLACED or ACCEPTED. Repeating a successful cancellation returns its timeline.",
    inputSchema: orderIdInput, outputSchema: trackingOutput,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  }, input => commerceResult(() => cancelOrder(profile.userId, input.order_id)));
  return server;
}

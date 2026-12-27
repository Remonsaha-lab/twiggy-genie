import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { db } from "../db.js";

export const diet = z.enum(["veg", "jain", "eggetarian", "nonveg"]);
export const allergens = z.array(z.string().trim().min(1).max(64)).max(32);
export const rupees = z.number().nonnegative().max(21_474_836).multipleOf(0.01);

const aliases: Record<string, string> = {
  peanuts: "peanut", eggs: "egg", tree_nuts: "tree_nut", treenuts: "tree_nut",
  "tree nuts": "tree_nut", milk: "dairy", soya: "soy",
};

export function normalizeAllergens(values: string[]) {
  return [...new Set(values.map(value => {
    const key = value.trim().toLowerCase().replace(/[ -]+/g, "_");
    return Object.hasOwn(aliases, key) ? aliases[key] : key;
  }))];
}

export const evalProfile = z.strictObject({
  diet, allergens, city: z.string().trim().min(1).max(100), budget: rupees,
});

export function tokenDigest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function issueToken(profile: z.infer<typeof evalProfile>) {
  const token = randomBytes(32).toString("base64url");
  await db.user.create({
    data: {
      authSubject: "eval:" + tokenDigest(token),
      profile: { create: {
        city: profile.city, diet: profile.diet, allergens: normalizeAllergens(profile.allergens),
        defaultBudgetPaise: Math.round(profile.budget * 100),
      } },
    },
  });
  return token;
}

export async function authenticate(authorization?: string) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization ?? "")?.[1];
  if (!token) return null;
  const session = await db.accountSession.findUnique({ where: {digest:tokenDigest(token)}, include:{user:{select:{profile:true}}} });
  if (session) return session.expiresAt.getTime() > Date.now() ? session.user.profile : null;
  const user = await db.user.findUnique({
    where: { authSubject: "eval:" + tokenDigest(token) }, select: { createdAt: true, profile: true },
  });
  if (!user || Date.now() - user.createdAt.getTime() >= 24 * 60 * 60 * 1000) return null;
  return user.profile;
}

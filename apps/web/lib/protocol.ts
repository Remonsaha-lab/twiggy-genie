export type Line = { dish_id:string; restaurant_id:string; name:string; quantity:number; line_total:number };
export type Cart = { items:Line[]; total:number; version:number; cart_id:string|null };
export type Quote = Cart & { confirmation_id:string; expires_at:string; eta_minutes:number; requires_high_value_ack:boolean };
export type Dish = { dish_id:string; name:string; price:number };
export type Browse = {kind:"restaurants"|"dishes"; restaurant_id?:string; offset:number};
export type Catalogue = {
  total:number;
  restaurants:{restaurant_id:string; name:string; cuisine:string; rating:number; matching_dish_count:number}[];
  dishes:(Dish & {restaurant_name:string; eta_minutes:number})[];
};
export type Event =
  | {kind:"user"|"text"|"error"; text:string}
  | {kind:"tool"; name:string; phase:"running"|"done"|"failed"}
  | {kind:"cart"; cart:Cart}
  | {kind:"preview"; quote:Quote; key:string; extra:boolean; phone?:string}
  | {kind:"clear"}
  | {kind:"dishes"; dishes:Dish[]}
  | {kind:"catalogue"; page:Browse; results:Catalogue}
  | {kind:"receipt"; id:string; total:number; phone?:string};
export type Send = (event:Event)=>void;
export const money = (value:number) => "₹" + value.toLocaleString("en-IN");

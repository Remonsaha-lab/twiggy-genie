const numberWords: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
const count = "(?:[1-9]\\d{0,5}|" + Object.keys(numberWords).join("|") + ")";

export function browseRequest(message:string) {
  const text=message.toLowerCase().replace(/[.!?]+$/,"").replace(/,?\s+please$/,"").trim()
    .replace(/^(?:(?:can|could|would|will) you |please |i (?:want|would like) to )+/,"")
    .replace(/^(?:(?:show|list|display|browse|find|suggest|recommend|give|tell|see|view|check out) (?:me )?|what (?:are |other )?|which )/,"")
    .replace(/^(?:the )?list of /,"")
    .replace(/ (?:are )?(?:available|open|near me|nearby|in my city|here|do you have|can i order)$/,"")
    .replace(/^(?:(?:all|the|some|any|more|other|another|different|alternative|available|open|nearby|of) )+/,"");
  if(/^(?:restaurants?|places to eat|food outlets)$/.test(text))return "restaurants";
  if(/^(?:dishes?|food items?|menu items?|options?|alternatives?|choices?|something else|anything else|what else|else|food|menus?)$/.test(text))return "dishes";
}

// A vague request needs a preference before Genie chooses a dish.
export function needsPreference(message: string) {
  return /^(?:(?:please )?(?:get|order|find|suggest|recommend|bring|give)(?: me)? |i (?:want|need) )?(?:something|anything|food|a meal)(?: (?:nice|good|tasty|delicious|yummy|great|special|different|to eat))?[.!?]*$/i.test(message);
}

export function namedRestaurant(message: string) {
  const match = /\b(?:from|at)\s+(?:the\s+)?(?:"([^"]+)"|([^,;.!?]+))/i.exec(message);
  if (!match) return;
  const name = (match[1] ?? match[2].split(/\s+(?:in|under|below|with|without|for|and|please|that|which|near|within|by)\b/i)[0]).trim();
  if (!name || name.length>100 || /^(?:most|least|around|about|₹|\d|my|any|a|an|the|nearby|your|here|there|home|work|me|restaurants?|places?|somewhere|bengaluru|mumbai|pune|delhi|hyderabad|chennai)\b/i.test(name)) return;
  return name;
}

// Only handle unambiguous single-dish requests. More complex requests go to the agent.
export function singleDish(message: string) {
  const text = message.toLowerCase().replace(/[.!?]+$/,"").replace(/,?\s+please$/,"").trim();
  const order = text.replace(/^(?:please\s+)?(?:order|add|get|bring|find|show|suggest|recommend|i want|i'd like|give me)\s+(?:me\s+)?/,"");
  const leading = new RegExp("^(" + count + ")\\s+([a-z]+(?: [a-z]+){0,3})(?: for (?:the |my )?[a-z]+)?$").exec(order);
  const trailing = new RegExp("^([a-z]+(?: [a-z]+){0,3}) for (" + count + ")(?: people| servings| persons)?$").exec(order);
  const name = leading?.[2] ?? trailing?.[1];
  const amount = leading?.[1] ?? trailing?.[2];
  if (!name || !amount || /\b(?:and|or|with|no|without|veg|vegetarian|jain|spicy|mild|cheap|healthy|something|anything|food|meals?|lunch|dinner|breakfast|snacks?|dishes?|items?|servings?|people|less|more|under|below|for|from|at)\b/.test(name)) return;
  const quantity = numberWords[amount] ?? Number(amount);
  return {dish_query: name.replace(/(?<!s)s$/, ""), quantity};
}

export function pricedCategory(message: string) {
  const match = /^(?:(?:find|show|suggest|get|order|recommend)(?: me)? )?(?:a |an |some )?(desserts?|sweets?|chinese food|south indian food|north indian food|street food|seafood|biryani)\s+(under|below|up to|at most)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d{1,2})?)(?:\s*(?:rs|rupees|inr))?[.!?]*$/i.exec(message);
  if (!match) return;
  const category = match[1].toLowerCase();
  const cuisine = /^(?:dessert|sweet)/.test(category) ? "Desserts" : category.replace(/ food$/,"");
  const paise = Math.round(Number(match[3])*100) - (/under|below/i.test(match[2]) ? 1 : 0);
  return {cuisine, max_price: Math.max(0,paise)/100, label:match[1], price:match[3], comparison:match[2]};
}

export function cancelOrderRequest(message: string): boolean {
  const text = message.trim();
  if (
    /\b(?:don'?t|do not|doesn'?t|does not|didn'?t|did not|won'?t|will not|wouldn'?t|would not|shouldn'?t|should not|never|mat)\b[^,.!?;]*\b(?:cancel|cancelled|canceled)\b|\bcancel\s+mat\b|\bnot\s+(?:to\s+)?(?:(?:want|need|try|going)\s+to\s+|have\s+(?:my|the|this|that)\s+order\s+)?(?:cancel|cancelled|canceled)\b/i.test(
      text,
    )
  ) {
    return false;
  }
  return (
    /\b(?:cancel|cancelling|canceling)\s+(?:(?:my|the|this|that|last|latest|recent|placed|current|active|mera|ye|yeh)\s+)*(?:(?:[\w-]+\s+){0,2}order\b|delivery\b|kar(?:\s*do|\s*de|\s*dijiye|\s*dena)?\b|(?:it|that|this)(?=\s*(?:[,?.!]|$|for\s+me\b|now\b|please\b))|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b)/i.test(
      text,
    ) ||
    /^(?:(?:please\s+|(?:can|could|would|will)\s+you\s+(?:please\s+)?|i(?:'d|\s+would|\s+want|\s+need)?\s+(?:like\s+)?to\s+|help\s+me\s+)*)cancel(?:\s+for\s+me)?(?:\s*,?\s*please)?[.!?]*$/i.test(
      text,
    ) ||
    /\border\b[^.!?]*\b(?:cancel|cancelled|canceled|रद्द)\b/i.test(text)
  );
}

export function isSpokenConfirmation(message: string): boolean {
  const text = message.trim();
  if (!text || text.includes("?")) return false;
  const normalized = text.replace(/\b(kar|bhej)\s+do\b/gi, "$1do");
  if (
    /\b(?:no|nope|nahi|nahin|naa|not|don'?t|do\s+not|mat|wait|ruko|stop|cancel|hold|but|change|edit|swap|replace|remove|delete|add|minus|plus|instead|actually|ek|do|teen|char|one|two|three|four|\d)\b|नहीं|मत|रुको|रद्द/i.test(
      normalized,
    )
  ) {
    return false;
  }
  return /^(?:(?:yes|yeah|yep|yup|sure|ok|okay|haan|ha|hanji|ji|theek\s*hai|thik\s*hai|confirm|please|go\s+ahead|place|order|kardo|kar\s*dijiye|kar\s*dena|it|the|my|this|that|now|bhejdo|done|final|हाँ|जी|ठीक\s*है|ऑर्डर|कर\s*दो|पक्का)[\s,.!?।-]*)+$/i.test(
    normalized,
  ) &&
    /\b(?:yes|yeah|yep|yup|sure|ok|okay|haan|ha|hanji|theek\s*hai|thik\s*hai|confirm|go\s+ahead|place|kardo|kar\s*dijiye|bhejdo|done|final)\b|हाँ|ठीक\s*है|कर\s*दो|पक्का/i.test(
      normalized,
    );
}

export function isSpokenDecline(message: string): boolean {
  return /^(?:no|nope|stop|never\s+mind|nahi|nahin|naa|mat\s+karo|ruko|rehne\s*do|chhodo|cancel\s+it|नहीं|मत\s*करो|रुको|रहने\s*दो)[.!?।]*$/i.test(
    message.trim(),
  );
}

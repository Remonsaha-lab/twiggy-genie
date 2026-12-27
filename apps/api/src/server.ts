import app from "./app.js";
import { startOrderSimulator } from "./commerce/orders.js";

const listener = app.listen(Number(process.env.PORT ?? 4000), "127.0.0.1", () => {
  const simulator = startOrderSimulator();
  listener.once("close", () => clearInterval(simulator));
});

import { z } from "zod";
import { connect } from "../../../../../lib/mcp";
import { current, sameOrigin } from "../../../../../lib/session";

export const runtime = "nodejs";

type TrackingPayload = {
  order_id: string;
  status: string;
  events: { status: string; timestamp: string }[];
};

const terminal = new Set(["DELIVERED", "CANCELLED"]);
const uuidSchema = z.string().uuid();

export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  if (!sameOrigin(req)) return new Response(null, { status: 403 });
  const session = await current();
  if (!session) return new Response("Please sign in.", { status: 401 });

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return Response.json({ error: "Invalid order ID." }, { status: 400 });
  }

  const encoder = new TextEncoder();
  let closed = false;
  req.signal.addEventListener("abort", () => { closed = true; });

  const stream = new ReadableStream({
    async start(controller) {
      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };

      let client;
      try {
        client = await connect(session.token);
        let lastKey = "";
        const deadline = Date.now() + 75_000;

        while (!closed && Date.now() < deadline) {
          const result = await client.callTool({ name: "track_order", arguments: { order_id: id } });
          if (result.isError || !result.structuredContent) {
            const msg = (result.content as { text?: string }[])?.[0]?.text ?? "Order not found.";
            send(`event: error\ndata: ${JSON.stringify({ error: msg })}\n\n`);
            break;
          }
          const payload = result.structuredContent as TrackingPayload;
          const key = `${payload.status}:${payload.events.length}`;
          if (key !== lastKey) {
            lastKey = key;
            send(`data: ${JSON.stringify(payload)}\n\n`);
          } else {
            send(": keepalive\n\n");
          }
          if (terminal.has(payload.status)) break;
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 3500);
            const onAbort = () => { clearTimeout(timer); resolve(); };
            req.signal.addEventListener("abort", onAbort, { once: true });
          });
        }
      } catch {
        send(`event: error\ndata: ${JSON.stringify({ error: "Tracking stream interrupted." })}\n\n`);
      } finally {
        await client?.close().catch(() => {});
        if (!closed) {
          closed = true;
          try { controller.close(); } catch {}
        }
      }
    },
    cancel() {
      closed = true;
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { base } from "./session";

export async function connect(token:string) {
  const client=new Client({name:"twiggy-genie-web",version:"1.0.0"});
  const transport=new StreamableHTTPClientTransport(new URL("/mcp",base),{
    requestInit:{headers:{Authorization:"Bearer "+token}},
  });
  try { await client.connect(transport); return client; }
  catch(error) { await client.close(); throw error; }
}

// Servidor MCP de inventario para las evals: los datos solo están aquí, así que el modelo tiene que usar sus tools.
// Arranca por stdio: `node mcp-inventory.mjs`.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const PRODUCTS = [
  { sku: "LMP-0042", name: "Lámpara de pie Arco", warehouse: "MAD-2" },
  { sku: "LMP-0107", name: "Lámpara de mesa Nube", warehouse: "BCN-1" },
  { sku: "SIL-0311", name: "Silla Nórdica roble", warehouse: "MAD-2" },
  { sku: "MES-0950", name: "Mesa extensible Duna", warehouse: "VLC-1" },
];
const STOCK = { "LMP-0042": 17, "LMP-0107": 0, "SIL-0311": 254, "MES-0950": 9 };

const server = new McpServer({ name: "inventory", version: "1.0.0" });
server.registerTool(
  "search_products",
  { description: "Search the product catalog by (part of) the product name. Returns sku, name and warehouse.", inputSchema: { query: z.string() } },
  async ({ query }) => {
    const q = query.toLowerCase();
    const hits = PRODUCTS.filter((p) => p.name.toLowerCase().includes(q));
    return { content: [{ type: "text", text: hits.length ? hits.map((p) => `${p.sku} | ${p.name} | ${p.warehouse}`).join("\n") : "No products found." }] };
  },
);
server.registerTool(
  "get_stock",
  { description: "Units in stock for a SKU (format AAA-0000).", inputSchema: { sku: z.string() } },
  async ({ sku }) => {
    if (!/^[A-Z]{3}-\d{4}$/.test(sku)) return { isError: true, content: [{ type: "text", text: `Invalid SKU "${sku}": expected format AAA-0000 (e.g. LMP-0042).` }] };
    if (!(sku in STOCK)) return { isError: true, content: [{ type: "text", text: `Unknown SKU ${sku}.` }] };
    return { content: [{ type: "text", text: `${sku}: ${STOCK[sku]} units` }] };
  },
);
await server.connect(new StdioServerTransport());

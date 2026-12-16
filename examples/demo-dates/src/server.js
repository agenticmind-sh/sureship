import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { orderRows } from './orders.js';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escape = (s) => String(s).replace(/[&<>"]/g, (c) => ENTITIES[c]);

/** The order list as a whole HTML page. */
export function page() {
  const rows = orderRows()
    .map((r) => `<tr><td>${escape(r.id)}</td><td>${escape(r.customer)}</td><td>${escape(r.total)}</td><td>${escape(r.placed)}</td></tr>`)
    .join('\n');
  return `<!doctype html><meta charset="utf-8"><title>Orders</title>
<h1>Orders</h1>
<table><tr><th>Order</th><th>Customer</th><th>Total</th><th>Placed</th></tr>
${rows}
</table>`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page());
  }).listen(port, () => console.log(`Orders on http://localhost:${port}`));
}

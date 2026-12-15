// Run a build of ShopCart: TARGET=<build> PORT=3000 node src/server.js
import { createApp } from './app.js';

const { app, target } = createApp({ target: process.env.TARGET });
const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`ShopCart [${target}] listening on http://localhost:${port}`));

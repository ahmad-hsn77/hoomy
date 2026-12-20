import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const source = new URL('../../hoomyDashboard/', import.meta.url);
const destination = new URL('../public/dashboard/', import.meta.url);
// Backend-only deployments use the checked-in bundle. Full repo builds refresh it.
try { await fs.access(source); } catch {
  await fs.access(new URL('index.html', destination));
  console.log('Using bundled dashboard');
  process.exit(0);
}
await fs.mkdir(destination, { recursive: true });
for (const name of ['index.html', 'app.js', 'announcements.js', 'theme.js', 'styles.css']) {
  await fs.copyFile(new URL(name, source), new URL(name, destination));
}
await fs.cp(new URL('assets/', source), new URL('assets/', destination), { recursive: true });
console.log('Dashboard bundled at', fileURLToPath(destination));

// What an error report may name of agentd (src/common/report.ts): its and its services' source files, its exception classes,
// routes and local models, read from
// this checkout when the shell is built, so that nothing else can stand in a report.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function agentdSources(repo) {
  const root = join(repo, 'agent/agentd');
  const files = readdirSync(root, { recursive: true }).map((path) => path.replaceAll('\\', '/'))
    .filter((path) => /\.(py|mjs)$/.test(path) && !/(^|\/)tests\//.test(path)).sort();
  const classes = files.flatMap((path) => [...readFileSync(join(root, path), 'utf8').matchAll(/^class (\w+)\(([^)]*)\)/gm)]
    .map(([, name, bases]) => ({ path, name, bases: bases.split(',').map((base) => base.trim().split('.').at(-1)) })));
  // Python's and its libraries' exceptions end in Error or Exception; agentd's are the classes that come from one, through any number of others.
  const raised = new Set();
  for (let had = -1; had !== raised.size;) {
    had = raised.size;
    for (const { name, bases } of classes) if (bases.some((base) => /(Error|Exception)$/.test(base) || raised.has(base))) raised.add(name);
  }
  const types = classes.filter(({ name }) => raised.has(name))
    .map(({ path, name }) => `${path.replace(/(\/__init__)?\.py$/, '').replaceAll('/', '.')}.${name}`);
  const routes = [...readFileSync(join(root, 'route_registry.py'), 'utf8').matchAll(/Route\("([A-Z]+)", "(\/[^"]*)"/g)]
    .map(([, method, path]) => `${method} ${path}`);
  for (const service of ['motion', 'mocap']) {
    files.push(...readdirSync(join(repo, service)).filter((name) => name.endsWith('.py')).map((name) => `services/${service}/${name}`).sort());
  }
  const models = [...JSON.parse(readFileSync(join(root, 'voice/breeze_models.json'), 'utf8')).models.map(({ id }) => id),
    ...JSON.parse(readFileSync(join(repo, 'protocol/settings/settings.json'), 'utf8')).find(({ key }) => key === 'motion_model').options];
  return { files, types, routes, models };
}

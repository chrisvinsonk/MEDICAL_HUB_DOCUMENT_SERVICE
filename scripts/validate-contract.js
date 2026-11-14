const spec = require('../contracts/openapi.json');
if (!spec.openapi || !spec.paths) { console.error('Invalid OpenAPI spec'); process.exit(1); }
const count = Object.keys(spec.paths).length;
console.log(`Contract validation passed (${count} paths)`);

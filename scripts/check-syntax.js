const fs = require('fs');
const path = require('path');
function walk(dir, out=[]) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (p.endsWith('.js')) out.push(p);
  }
  return out;
}
for (const f of walk(path.join(__dirname, '..', 'src'))) require('child_process').execFileSync(process.execPath, ['--check', f], { stdio: 'inherit' });
console.log('Syntax/build checks passed');

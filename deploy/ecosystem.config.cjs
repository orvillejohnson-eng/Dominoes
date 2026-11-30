// PM2 process file. Settings come from the .env file in the project folder.
const fs = require('fs');
const path = require('path');
const env = { NODE_ENV: 'production', PORT: '3000' };
const file = path.join(__dirname, '..', '.env');
if (fs.existsSync(file)) {
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
module.exports = { apps: [{ name: 'dominoes', script: 'server/server.js', cwd: path.join(__dirname, '..'), env, max_memory_restart: '400M' }] };

const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('data/apaaman.db');

// Use prepare/all to query
console.log('Database opened successfully');

try {
  // Method: Use prepare statement to list tables
  const stmt = db.prepare("SELECT name FROM sqlite_master WHERE type='table'");
  const tables = stmt.all();
  console.log('Tables found:', tables.length);
  console.log('Table names:', tables.map(t => t.name));
  
  for (const t of tables) {
    const data = db.prepare('SELECT * FROM ' + t.name).all();
    console.log('\n' + t.name + ' (count: ' + data.length + '):');
    console.log(JSON.stringify(data.slice(0, 2), null, 2));
  }
} catch (e) {
  console.error('Error:', e.message);
}
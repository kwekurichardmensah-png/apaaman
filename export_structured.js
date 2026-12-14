const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('data/apaaman.db');

const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name != 'sqlite_sequence'").all();

console.log('=== STRUCTURED DATABASE EXPORT ===\n');

for (const t of tables) {
  const tableName = t.name;
  const count = db.prepare('SELECT COUNT(*) as cnt FROM ' + tableName).get().cnt;
  const data = db.prepare('SELECT * FROM ' + tableName).all();
  
  console.log(`Table: ${tableName}`);
  console.log(`  Records: ${count}`);
  
  if (count > 0) {
    // Get column names from first row
    const columns = Object.keys(data[0]);
    console.log(`  Columns: ${columns.join(', ')}`);
    
    // Output first 3 records as sample
    console.log(`  Sample records:`);
    for (let i = 0; i < Math.min(3, data.length); i++) {
      console.log(`  --- Record ${i + 1} ---`);
      console.log(`  ${JSON.stringify(data[i], null, 2)}`);
    }
  }
  console.log('');
}

console.log('=== EXPORT COMPLETE ===');
console.log('Use this data to migrate to your hosted database.');
console.log('Map each table/column to your cloud database schema.');
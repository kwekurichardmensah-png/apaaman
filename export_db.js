const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");

const storageRoot = process.env.APAAMAN_STORAGE_DIR || __dirname;
const db = new DatabaseSync(path.join(storageRoot, "data", "apaaman.db"));

// List all tables
// sqlite_master columns: type, name, tbl_name, rootpage, sql
const result = db.exec("SELECT name FROM sqlite_master WHERE type='table'");
console.log("exec result type:", typeof result);
console.log("exec result:", JSON.stringify(result));
if (Array.isArray(result)) {
  const tables = result.map(r => r.name).filter(n => n);
} else {
  // object form
  const tables = Object.keys(result).filter(n => n);
}
console.log("Tables:", tables);

// Export each table data
for (const table of tables) {
  const data = db.prepare('SELECT * FROM ' + table).all();
  console.log("\n" + table + " (count: " + data.length + "):");
  console.log(JSON.stringify(data.slice(0, 3), null, 2)); // first 3 rows
}
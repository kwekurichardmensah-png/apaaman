@echo off
cd C:\Users\fried\OneDrive\Desktop\apaaman
call .venv\Scripts\Activate.ps1
node -e '
const {DatabaseSync} = require("node:sqlite");
const db = new DatabaseSync("data/apaaman.db");

// List all tables
const result = db.exec("SELECT name FROM sqlite_master WHERE type=\"table\"");
console.log("Result type:", typeof result);
console.log("Result:", JSON.stringify(result));

if (Array.isArray(result)) {
  const tables = result.map(r => r.name).filter(n => n);
  console.log("Tables:", tables);
  
  for (const table of tables) {
    const data = db.prepare("SELECT * FROM " + table).all();
    console.log("\n" + table + " (count: " + data.length + "):");
    console.log(JSON.stringify(data.slice(0, 2), null, 2));
  }
} else {
  console.log("Result is object, keys:", Object.keys(result));
}
'
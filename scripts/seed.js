const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Pool } = require("pg");

require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required. Copy .env.example and configure a PostgreSQL connection with pgvector.");
  process.exitCode = 1;
} else {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const root = path.resolve(__dirname, "..");
  const files = ["loan-main.cbl", "loan.cpy"].map(name => ({
    path: name,
    content: fs.readFileSync(path.join(root, "sample", name), "utf8")
  }));
  const rules = JSON.parse(fs.readFileSync(path.join(root, "sample", "rules.json"), "utf8"));
  const tests = JSON.parse(fs.readFileSync(path.join(root, "sample", "tests.json"), "utf8"));
  const loans = JSON.parse(fs.readFileSync(path.join(root, "sample", "loans.json"), "utf8"));

  function embedding(text) {
    const vector = Array(64).fill(0);
    for (const token of text.toLowerCase().match(/[a-z0-9-]+/g) || []) {
      const digest = crypto.createHash("sha256").update(token).digest();
      vector[digest.readUInt16LE(0) % vector.length] += digest[2] & 1 ? 1 : -1;
    }
    const norm = Math.sqrt(vector.reduce((sum, item) => sum + item * item, 0)) || 1;
    return `[${vector.map(item => item / norm).join(",")}]`;
  }

  async function seed() {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(fs.readFileSync(path.join(root, "db", "schema.sql"), "utf8"));
      await client.query(
        "INSERT INTO projects (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, updated_at = CURRENT_TIMESTAMP",
        ["sample-loan", "YAPBYTE ALPHONSO sample loan project"]
      );
      for (const file of files) {
        await client.query(
          "INSERT INTO project_files (project_id, path, content, embedding) VALUES ($1, $2, $3, $4::vector) ON CONFLICT (project_id, path) DO UPDATE SET content = EXCLUDED.content, embedding = EXCLUDED.embedding",
          ["sample-loan", file.path, file.content, embedding(file.content)]
        );
      }
      for (const rule of rules) {
        await client.query(
          "INSERT INTO business_rules (project_id, rule_id, name, rule_text, mandatory, embedding) VALUES ($1, $2, $3, $4, $5, $6::vector) ON CONFLICT (project_id, rule_id) DO UPDATE SET name = EXCLUDED.name, rule_text = EXCLUDED.rule_text, mandatory = EXCLUDED.mandatory, embedding = EXCLUDED.embedding",
          ["sample-loan", rule.id, rule.name, rule.text, rule.mandatory, embedding(`${rule.name}: ${rule.text}`)]
        );
      }
      for (const test of tests) {
        await client.query(
          "INSERT INTO project_tests (project_id, test_id, name, balance, rate, expected_rate, expected_interest) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (project_id, test_id) DO UPDATE SET name = EXCLUDED.name, balance = EXCLUDED.balance, rate = EXCLUDED.rate, expected_rate = EXCLUDED.expected_rate, expected_interest = EXCLUDED.expected_interest",
          ["sample-loan", test.id, test.name, test.balance, test.rate, test.expectedRate || null, test.expectedInterest || null]
        );
      }
      for (const loan of loans) {
        await client.query(
          "INSERT INTO loan_records (project_id, loan_id, balance, rate) VALUES ($1, $2, $3, $4) ON CONFLICT (project_id, loan_id) DO UPDATE SET balance = EXCLUDED.balance, rate = EXCLUDED.rate",
          ["sample-loan", loan.id, loan.balance, loan.rate]
        );
      }
      await client.query("COMMIT");
      console.log(`Seeded the sample/mock COBOL project, ${files.length} files, ${rules.length} rules, ${tests.length} tests, and ${loans.length} loan records.`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  seed().catch(error => {
    console.error(`Seed failed: ${error.message}`);
    process.exitCode = 1;
  }).finally(() => pool.end());
}

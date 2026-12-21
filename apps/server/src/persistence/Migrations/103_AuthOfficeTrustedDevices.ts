import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS auth_office_trusted_devices (
      proof_key_thumbprint TEXT PRIMARY KEY,
      label TEXT,
      added_at TEXT NOT NULL
    )
  `;
});

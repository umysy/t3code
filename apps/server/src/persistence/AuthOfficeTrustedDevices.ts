import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { type AuthPairingLinkRepositoryError, PersistenceSqlError } from "./Errors.ts";

export const AuthOfficeTrustedDeviceRecord = Schema.Struct({
  proofKeyThumbprint: Schema.String,
  label: Schema.NullOr(Schema.String),
  addedAt: Schema.DateTimeUtcFromString,
});
export type AuthOfficeTrustedDeviceRecord = typeof AuthOfficeTrustedDeviceRecord.Type;

const AddInput = Schema.Struct({
  proofKeyThumbprint: Schema.String,
  label: Schema.NullOr(Schema.String),
  addedAt: Schema.DateTimeUtcFromString,
});

const ThumbprintInput = Schema.Struct({ proofKeyThumbprint: Schema.String });

/** Device proof keys allowed to bypass office TOTP on the office origin. */
export class AuthOfficeTrustedDeviceRepository extends Context.Service<
  AuthOfficeTrustedDeviceRepository,
  {
    readonly add: (
      input: typeof AddInput.Type,
    ) => Effect.Effect<AuthOfficeTrustedDeviceRecord, AuthPairingLinkRepositoryError>;
    readonly isTrusted: (
      proofKeyThumbprint: string,
    ) => Effect.Effect<boolean, AuthPairingLinkRepositoryError>;
    readonly list: () => Effect.Effect<
      ReadonlyArray<AuthOfficeTrustedDeviceRecord>,
      AuthPairingLinkRepositoryError
    >;
    readonly remove: (
      proofKeyThumbprint: string,
    ) => Effect.Effect<boolean, AuthPairingLinkRepositoryError>;
  }
>()("t3/persistence/AuthOfficeTrustedDevices/AuthOfficeTrustedDeviceRepository") {}

const sqlError = (operation: string) => (cause: unknown) =>
  new PersistenceSqlError({ operation, cause });

/** @public */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const upsertRow = SqlSchema.findOne({
    Request: AddInput,
    Result: AuthOfficeTrustedDeviceRecord,
    execute: ({ proofKeyThumbprint, label, addedAt }) =>
      sql`
        INSERT INTO auth_office_trusted_devices (proof_key_thumbprint, label, added_at)
        VALUES (${proofKeyThumbprint}, ${label}, ${addedAt})
        ON CONFLICT (proof_key_thumbprint) DO UPDATE
          SET label = COALESCE(excluded.label, auth_office_trusted_devices.label)
        RETURNING
          proof_key_thumbprint AS "proofKeyThumbprint",
          label AS "label",
          added_at AS "addedAt"
      `,
  });

  const isTrustedRow = SqlSchema.findAll({
    Request: ThumbprintInput,
    Result: Schema.Struct({ proofKeyThumbprint: Schema.String }),
    execute: ({ proofKeyThumbprint }) =>
      sql`
        SELECT proof_key_thumbprint AS "proofKeyThumbprint"
        FROM auth_office_trusted_devices
        WHERE proof_key_thumbprint = ${proofKeyThumbprint}
      `,
  });

  const listRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AuthOfficeTrustedDeviceRecord,
    execute: () =>
      sql`
        SELECT
          proof_key_thumbprint AS "proofKeyThumbprint",
          label AS "label",
          added_at AS "addedAt"
        FROM auth_office_trusted_devices
        ORDER BY added_at DESC, proof_key_thumbprint
      `,
  });

  const removeRows = SqlSchema.findAll({
    Request: ThumbprintInput,
    Result: Schema.Struct({ proofKeyThumbprint: Schema.String }),
    execute: ({ proofKeyThumbprint }) =>
      sql`
        DELETE FROM auth_office_trusted_devices
        WHERE proof_key_thumbprint = ${proofKeyThumbprint}
        RETURNING proof_key_thumbprint AS "proofKeyThumbprint"
      `,
  });

  const add: AuthOfficeTrustedDeviceRepository["Service"]["add"] = (input) =>
    upsertRow(input).pipe(Effect.mapError(sqlError("AuthOfficeTrustedDeviceRepository.add")));

  const isTrusted: AuthOfficeTrustedDeviceRepository["Service"]["isTrusted"] = (
    proofKeyThumbprint,
  ) =>
    isTrustedRow({ proofKeyThumbprint }).pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(sqlError("AuthOfficeTrustedDeviceRepository.isTrusted")),
    );

  const list: AuthOfficeTrustedDeviceRepository["Service"]["list"] = () =>
    listRows(undefined).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(sqlError("AuthOfficeTrustedDeviceRepository.list")),
    );

  const remove: AuthOfficeTrustedDeviceRepository["Service"]["remove"] = (proofKeyThumbprint) =>
    removeRows({ proofKeyThumbprint }).pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(sqlError("AuthOfficeTrustedDeviceRepository.remove")),
    );

  return {
    add,
    isTrusted,
    list,
    remove,
  } satisfies AuthOfficeTrustedDeviceRepository["Service"];
});

export const layer = Layer.effect(AuthOfficeTrustedDeviceRepository, make);

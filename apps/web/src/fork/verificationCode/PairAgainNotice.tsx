import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { connectionRoutes, routeHttpBaseUrl } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { T, Var } from "gt-react";

import { Button } from "~/components/ui/button";
import { environmentCatalog } from "~/connection/catalog";
import { addEnvironmentPrefillAtom } from "~/state/linkedThreadView";

/** Follows "Erase and continue" on a computer that was paired by an older version. */
export function PairAgainNotice({
  environmentId,
  host,
}: {
  readonly environmentId: EnvironmentId;
  readonly host: string;
}) {
  const entry = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  const setPrefill = useAtomSet(addEnvironmentPrefillAtom);
  const navigate = useNavigate();
  return (
    <div className="flex flex-col items-center gap-4 text-sm text-muted-foreground">
      <p>
        <T>
          The old pairing between this computer and <Var>{host}</Var> no longer works. Pair them
          again, then enter a code.
        </T>
      </p>
      <Button
        onClick={() => {
          const address =
            entry === undefined
              ? null
              : (connectionRoutes(entry)
                  .map(routeHttpBaseUrl)
                  .find((url) => url !== null) ?? null);
          setPrefill({ environmentId, label: host, host: address });
          void navigate({ to: "/settings/connections" });
        }}
      >
        <T>Pair again</T>
      </Button>
    </div>
  );
}

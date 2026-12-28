import { T, useGT, useLocale } from "gt-react";
import { memo, useState } from "react";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProgramSnapshot } from "@t3tools/contracts/programs";
import { bytes, orderRows, usageRows } from "@t3tools/client-runtime/state/factory";

const UsageRow = memo(function UsageRow({
  name,
  cpuPercent,
  memoryBytes,
  partial,
  diskBytes,
  diskPartial,
}: {
  name: string;
  cpuPercent: number | null;
  memoryBytes: number | null;
  partial: boolean;
  diskBytes: number | null;
  diskPartial: boolean;
}) {
  const gt = useGT(),
    locale = useLocale();
  const unknown = gt`Unknown`;
  const value = (size: string, isPartial: boolean) => (isPartial ? gt`At least ${size}` : size);
  return (
    <tr className="border-t">
      <th scope="row" className="wrap-anywhere py-2 text-left font-normal">
        {name}
      </th>
      <td>
        {cpuPercent === null
          ? unknown
          : value(cpuPercent.toLocaleString(locale, { maximumFractionDigits: 1 }) + "%", partial)}
      </td>
      <td>{memoryBytes === null ? unknown : value(bytes(memoryBytes, unknown), partial)}</td>
      <td>{diskBytes === null ? unknown : value(bytes(diskBytes, unknown), diskPartial)}</td>
    </tr>
  );
});
export function Usage({
  snapshot,
  projects,
  heading = true,
}: {
  heading?: boolean;
  snapshot: ProgramSnapshot;
  projects: ReadonlyMap<ProjectId, string>;
}) {
  const gt = useGT();
  const [locked, setLocked] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { active, quiet } = usageRows(snapshot, projects);
  const [previous, setPrevious] = useState<ProjectId[]>([]);
  const ordered = orderRows(active, previous, locked);
  if (previous.length !== ordered.length || ordered.some((row, i) => previous[i] !== row.projectId))
    setPrevious(ordered.map((row) => row.projectId));
  const row = (r: ProgramSnapshot["projects"][number]) => (
    <UsageRow
      key={r.projectId}
      name={projects.get(r.projectId) ?? r.projectId}
      cpuPercent={r.cpuPercent}
      memoryBytes={r.memoryBytes}
      partial={r.partial}
      diskBytes={r.disk?.bytes ?? null}
      diskPartial={r.disk?.partial ?? false}
    />
  );
  return (
    <section onPointerEnter={() => setLocked(true)} onPointerLeave={() => setLocked(false)}>
      {heading && (
        <h3 className="mb-2 font-medium">
          <T>Use of this computer</T>
        </h3>
      )}
      <table className="w-full table-fixed text-right text-xs tabular-nums">
        <thead className="text-muted-foreground">
          <tr>
            <th className="w-[32%] py-2 text-left font-medium">
              <T>Project</T>
            </th>
            <th className="w-[18%] font-medium">
              <T>CPU</T>
            </th>
            <th className="font-medium">
              <T>Memory</T>
            </th>
            <th className="font-medium">
              <T>Disk</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {ordered.map(row)}
          {expanded && quiet.map(row)}
        </tbody>
      </table>
      {quiet.length > 0 && (
        <button
          className="w-full cursor-pointer border-t py-2 text-left text-xs text-muted-foreground hover:text-foreground"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "▾ " : "▸ "}
          {gt`Projects without programs (${quiet.length})`}
        </button>
      )}
    </section>
  );
}

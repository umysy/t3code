import { T, useGT, useLocale } from "gt-react";
import { useState } from "react";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProgramSnapshot, ProjectUse } from "@t3tools/contracts/programs";
import { orderRows, usageRows } from "./floor";

export function bytes(value: number | null, unknown: string) {
  if (value === null) return unknown;
  if (value === 0) return "0 B";
  const i = Math.min(4, Math.floor(Math.log2(value) / 10));
  return Number((value / 1024 ** i).toFixed(1)) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][i];
}

export function Usage({
  snapshot,
  projects,
}: {
  snapshot: ProgramSnapshot;
  projects: ReadonlyMap<ProjectId, string>;
}) {
  const gt = useGT(),
    locale = useLocale();
  const unknown = gt`Unknown`;
  const [locked, setLocked] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { active, quiet } = usageRows(snapshot, projects);
  const [previous, setPrevious] = useState<ProjectId[]>([]);
  const ordered = orderRows(active, previous, locked);
  if (previous.length !== ordered.length || ordered.some((row, i) => previous[i] !== row.projectId))
    setPrevious(ordered.map((row) => row.projectId));
  function row({ projectId, cpuPercent, memoryBytes, disk }: ProjectUse) {
    const name = projects.get(projectId) ?? projectId;
    return (
      <tr className="border-t" key={projectId}>
        <th scope="row" className="wrap-anywhere py-2 text-left font-normal">
          {name}
        </th>
        <td>
          {cpuPercent === null
            ? unknown
            : cpuPercent.toLocaleString(locale, { maximumFractionDigits: 1 }) + "%"}
        </td>
        <td>{bytes(memoryBytes, unknown)}</td>
        <td>
          {!disk
            ? unknown
            : disk.partial
              ? gt`At least ${bytes(disk.bytes, unknown)}`
              : bytes(disk.bytes, unknown)}
        </td>
      </tr>
    );
  }
  return (
    <section onPointerEnter={() => setLocked(true)} onPointerLeave={() => setLocked(false)}>
      <h3 className="mb-2 font-medium">
        <T>Use of this computer</T>
      </h3>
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

// oxlint-disable effecttsgo/node-builtin-import -- Windows job, IPC and junction integration fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WindowsAgentJob } from "@t3tools/shared/AgentScope";
import { windowsKillJob } from "../../../process/windowsJob.ts";
import { BackgroundCommands } from "../../BackgroundCommands.ts";
import { shellReader } from "../evidence.ts";
import { nativeWindows, type Native } from "./native.ts";
import { windowsSource, sum } from "./source.ts";
import { normalize, sizes, folderUsage } from "./disk.ts";

const message = (child: NodeChildProcess.ChildProcess) =>
  new Promise<{ ready: number; exited: number }>((resolve, reject) => {
    const fail = () => reject(Error("Child unavailable"));
    child.once("exit", fail);
    child.once("message", (value) => {
      child.off("exit", fail);
      resolve(value as { ready: number; exited: number });
    });
  });

const fixture = String.raw`
const {spawn}=require("node:child_process");
const children=new Map();
process.on("message",({op,thread,pid})=>{
 if(op==="connect"){
   const socket=require("node:net").connect(pid,"127.0.0.1",()=>process.send({ready:socket.localPort}));
   return;
 }
 if(op==="forward"){children.get(pid).send({op:"connect",pid:Number(thread)});return}
 if(op==="exit"){process.exit(0)}
 if(op==="child"||op==="late"||op==="nested"){children.get(pid).send({op:op==="nested"?"claude-shell":op==="late"?"slow":"start"});return}
 if(op==="finish"){children.get(pid).send({op:"exit"});return}
 const env={...process.env};
 if(op==="slow")env.SLOW_EXIT="1";
 if(thread)Object.assign(env,{CODEX_THREAD_ID:thread,CODEX_SESSION_ID:"test",CODEX_TOOL_CALL_ID:"test"});
 if(op.startsWith("orphan-")){
   const flavor=op.slice(7);
   if(flavor==="claude"||flavor==="hook"||flavor==="mcp"){
     Object.assign(env,{CLAUDECODE:"1",CLAUDE_CODE_SESSION_ID:"provider",CLAUDE_CODE_CHILD_SESSION:"1",CLAUDE_PID:String(process.pid),CLAUDE_CODE_EXECPATH:"fixture",T3CODE_THREAD_ID:"one"});
     if(flavor!=="claude"){env.CLAUDE_PROJECT_DIR="fixture";delete env.CLAUDE_CODE_EXECPATH}
     if(flavor==="mcp"){delete env.CLAUDE_PID;delete env.CLAUDE_CODE_CHILD_SESSION;env.CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS="fixture"}
   }
   if(flavor==="hook"||flavor==="mcp"){
     Object.assign(env,{CODEX_THREAD_ID:"one",CODEX_SESSION_ID:"fixture"});
     if(flavor==="mcp")Object.assign(env,{T3CODE_MCP_SERVER:"1",CODEX_TOOL_CALL_ID:"fixture"});
   }
   const net=require("node:net");
   const server=net.createServer();
   let exited=false,ready=0;
   const done=()=>{if(exited&&ready){server.close();process.send({ready})}};
   server.once("connection",socket=>socket.once("data",b=>{ready=Number(b.toString());socket.destroy();done()}));
   server.listen(0,"127.0.0.1",()=>{
     const win=process.env.SystemRoot+"\\System32";
     env.PATH=require("node:path").dirname(process.execPath)+";"+win+";"+process.env.SystemRoot;
     env.WORKER="require('node:net').connect("+server.address().port+",'127.0.0.1',function(){this.end(String(process.pid))});setTimeout(()=>process.exit(0),60000)";
     let file=win+"\\cmd.exe",args=["/d","/c",'start /b node -e "eval(process.env.WORKER)"'],verbatim=true;
     if(flavor==="ps"){
       file=win+"\\WindowsPowerShell\\v1.0\\powershell.exe";
       args=["-NoProfile","-NonInteractive","-Command","Start-Process node -WindowStyle Hidden -ArgumentList '-e','eval(process.env.WORKER)'"];
       verbatim=false;
     }else if(flavor==="bash"||flavor==="exec"){
       file="C:\\Program Files\\Git\\bin\\bash.exe";
       args=["-c","export READY=1; "+(flavor==="exec"?"(exec node -e 'eval(process.env.WORKER)') &":"node -e 'eval(process.env.WORKER)' &")];
       verbatim=false;
     }
     const shell=spawn(file,args,{env,windowsHide:true,windowsVerbatimArguments:verbatim,stdio:"ignore"});
     shell.once("exit",code=>{if(code!==0){process.send({ready:-1});return}exited=true;done()});
   });
   return;
 }
 if(op.startsWith("claude-")){
   Object.assign(env,{CLAUDECODE:"1",CLAUDE_CODE_SESSION_ID:"provider",CLAUDE_CODE_CHILD_SESSION:"1",CLAUDE_PID:String(process.pid),CLAUDE_CODE_EXECPATH:"fixture",T3CODE_THREAD_ID:"one"});
   if(op==="claude-hook"||op==="claude-mcp"){env.CLAUDE_PROJECT_DIR="fixture";delete env.CLAUDE_CODE_EXECPATH}
   if(op==="claude-mcp"){delete env.CLAUDE_PID;delete env.CLAUDE_CODE_CHILD_SESSION;env.CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS="fixture"}
   if(op==="claude-pid")env.CLAUDE_PID="1";
   if(op==="claude-session")env.CLAUDE_CODE_SESSION_ID="other";
   if(op==="claude-project")env.CLAUDE_PROJECT_DIR="fixture";

 }
 if(op==="cleared")for(const key of Object.keys(env))delete env[key];
 if(op==="shell"||op==="mcp"||(op.startsWith("claude-")&&op!=="claude-cli")){
   if(op==="mcp")delete env.CODEX_TOOL_CALL_ID;
   const shell=spawn(process.env.SystemRoot+"\\System32\\cmd.exe",["/d","/q","/k","echo ready"],{windowsHide:true,env,stdio:["pipe","pipe","ignore"]});
   shell.stdout.once("data",()=>process.send({ready:shell.pid}));
   return;
 }
 const child=spawn(process.execPath,["-e",process.env.FIXTURE],{windowsHide:true,detached:!!process.env.CODEX_THREAD_ID,env,stdio:["ignore","ignore","ignore","ipc"]});
 children.set(child.pid,child);
 child.on("message",msg=>process.send(msg));
 child.on("exit",()=>process.send({exited:child.pid}));
});
if(process.env.SLOW_EXIT)process.once("disconnect",()=>setTimeout(()=>process.exit(0),240));
require("node:net").createServer().listen(0,"127.0.0.1",()=>process.send({ready:process.pid}));
setTimeout(()=>process.exit(0),60000);
`;
const run = Effect.runPromise;
const makeChild = (env: NodeJS.ProcessEnv = {}) =>
  NodeChildProcess.spawn(process.execPath, ["-e", fixture], {
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { SystemRoot: process.env.SystemRoot, FIXTURE: fixture, ...env },
  });
const read = shellReader("CODEX_THREAD_ID", (nativeThread) => ({
  nativeThread,
  threadId: nativeThread,
}));
const project = ProjectId.make("project");
const projects = (ids: ThreadId[]) => Effect.succeed(new Map(ids.map((id) => [id, project])));
async function setup() {
  const backgroundCommands = new BackgroundCommands();
  const order: string[] = [];
  const root = makeChild();
  const id = root.pid!;
  const names = new Map([[id, "codex.exe"]]);
  const native = nativeWindows();
  const flags = {
    noRoot: false,
    extraRoot: 0,
    session: "provider",
    unopenable: 0,
    transient: 0,
    fail: false,
    reuse: false,
    deny: false,
    inherited: false,
    orphan: 0,
    agent: "codex",
  };
  let handles = 0;
  const api: Native = {
    ...native,
    acquire(pid, terminate) {
      if (terminate && flags.deny) return null;
      if (pid === flags.unopenable) return null;
      if (pid === flags.transient) {
        flags.transient = 0;
        return null;
      }
      const h = native.acquire(pid, terminate);
      if (!h) return null;
      handles++;
      return {
        ...h,
        end: () => {
          order.push("end");
          return h.end();
        },
        close: () => {
          handles--;
          h.close();
        },
        mark: (proof) => !(pid === id && flags.inherited) && h.mark(proof),
        inspect() {
          const row = h.inspect();
          return row
            ? {
                ...row,
                ppid: pid === flags.orphan ? 0 : row.ppid,
                name: names.get(pid) ?? row.name,
              }
            : null;
        },
        times() {
          const times = h.times();
          return times && terminate && flags.reuse
            ? { ...times, created: times.created + 1n }
            : times;
        },
      };
    },
  };
  const ready = message(root);
  const job = windowsKillJob(id);
  if (!job) {
    root.kill();
    throw Error("Fixture job unavailable");
  }
  const jobs = (): WindowsAgentJob[] => {
    const claude = flags.agent === "claude";
    const reader = claude
      ? shellReader("CLAUDECODE", () => ({
          nativeThread: flags.session,
          threadId: "one",
          backgroundCommands,
        }))
      : read;
    const pids = flags.fail
      ? null
      : (job.pids()?.filter((pid) => !flags.noRoot || pid !== id) ?? null);
    return [
      {
        unit: String(id),
        agent: flags.agent,
        shared: !claude,
        rootPid: id,
        roots: flags.extraRoot ? [id, flags.extraRoot] : [id],
        sessionId: String(id),
        threadId: claude ? "one" : undefined,
        pids,
        shells: reader(pids?.filter((pid) => pid !== id && pid !== flags.extraRoot) ?? []),
      },
    ];
  };
  const { source, release } = windowsSource(api, jobs, projects, NodeOS.cpus().length, () =>
    Effect.succeed([]),
  );
  const cleanup = () => {
    release();
    native.release();
    job.release();
  };
  try {
    await ready;
  } catch {
    cleanup();
    throw Error("Fixture unavailable");
  }
  const send = async (op: string, thread?: string, pid?: number) => {
    const reply = message(root);
    root.send({ op, thread, pid });
    const msg = await reply;
    if (op === "start" && thread) names.set(msg.ready, "powershell.exe");
    return Number(msg.ready ?? msg.exited);
  };
  const sample = async () => {
    const s = await run(source.sample);
    if (s.coverage !== "ready") throw Error("Sample unavailable");
    return s.programs;
  };
  return {
    id,
    backgroundCommands,
    order,
    api,
    names,
    source,
    jobs,
    flags,
    cleanup,
    send,
    sample,
    get handles() {
      return handles;
    },
  };
}
// oxlint-disable-next-line t3code/no-global-process-runtime -- Only real Windows can create these jobs.
describe.skipIf(NodeOS.platform() !== "win32")("Windows program source", () => {
  it.each(["CLAUDECODE", "CODEX_THREAD_ID", "T3CODE_THREAD_ID"])(
    "treats a TCP peer outside every job as unknown even with %s",
    async (name) => {
      const f = await setup();
      const outside = makeChild({ [name]: "test" });
      const sockets = new Set<NodeNet.Socket>();
      const server = NodeNet.createServer((socket) => sockets.add(socket));
      try {
        await message(outside);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw Error("Missing port");
        const reply = message(outside);
        outside.send({ op: "connect", pid: address.port });
        const peer = { clientPort: (await reply).ready, serverPort: address.port, ipv6: false };
        expect(await run(f.source.caller(peer))).toEqual({ kind: "unknown", why: "outside-job" });
      } finally {
        for (const socket of sockets) socket.destroy();
        outside.kill();
        server.close();
        f.cleanup();
      }
    },
  );
  it("identifies a TCP peer only in a dedicated job, even when a shared shell has matching marks", async () => {
    const f = await setup();
    const outside = makeChild();
    const server = NodeNet.createServer();
    const sockets = new Set<NodeNet.Socket>();
    server.on("connection", (socket) => sockets.add(socket));
    try {
      await message(outside);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw Error("Missing port");
      const serverPort = address.port;
      const identify = (clientPort: number) =>
        run(f.source.caller({ clientPort, serverPort, ipv6: false }));
      const reply = message(outside);
      outside.send({ op: "connect", pid: serverPort });
      const port = (await reply).ready;
      expect(await identify(port)).toEqual({ kind: "unknown", why: "outside-job" });
      expect(await identify(0)).toEqual({ kind: "unknown", why: "process" });
      f.flags.fail = true;
      expect(await identify(port)).toEqual({ kind: "unknown", why: "sessions" });
      f.flags.fail = false;
      const connect = async (pid: number) =>
        identify(await f.send("forward", String(serverPort), pid));
      const marked = await f.send("start", "one");
      expect(await connect(marked)).toEqual({ kind: "unknown", why: "thread" });
      expect((await f.sample()).find((p) => p.id.pid === marked)?.owner.kind).toBe("command");
      f.flags.orphan = await f.send("start", "two");
      expect(await connect(f.flags.orphan)).toEqual({ kind: "unknown", why: "thread" });
      expect((await f.sample()).find((p) => p.id.pid === f.flags.orphan)?.owner.kind).toBe(
        "command",
      );
      expect(await connect(await f.send("cleared", "one"))).toEqual({
        kind: "unknown",
        why: "thread",
      });
      expect(await connect(await f.send("mismatch", "forged"))).toEqual({
        kind: "unknown",
        why: "thread",
      });
      f.flags.agent = "claude";
      f.names.set(f.id, "claude.exe");
      const claude = await f.send("claude-cli");
      f.names.set(claude, "cmd.exe");
      expect(await connect(claude)).toEqual({ kind: "agent", threadId: "one" });
    } finally {
      server.close();
      for (const socket of sockets) socket.destroy();
      outside.kill();
      f.cleanup();
    }
  });
  it("separates two threads, protects helpers, denies stale handles and leaves neighbours alone", async () => {
    const f = await setup();
    const neighbour = makeChild();
    try {
      await message(neighbour);
      const a = await f.send("start", "one"),
        b = await f.send("start", "two"),
        mcp = await f.send("start");
      const first = await f.sample();
      const command = first.find((p) => p.id.pid === a)!;
      expect(command.owner).toMatchObject({ kind: "command", threadId: "one" });
      expect(command.cpuPercent).toBeNull();
      expect(sum([command, { ...command, cpuPercent: 5 }], "cpuPercent")).toBe(5);
      expect(sum([command], "cpuPercent")).toBeNull();
      const before = f.handles;
      await run(f.source.end(command.id, Effect.die("revalidation failure")));
      expect(f.handles).toBe(before);
      const broken = windowsSource(
        f.api,
        f.jobs,
        () => Effect.die("project failure"),
        1,
        () => Effect.succeed([]),
      );
      expect((await run(broken.source.sample)).coverage).toBe("failed");
      expect(f.handles).toBe(before);
      expect(command.memoryBytes).toBeGreaterThan(0);
      expect(command.listening).toBe(true);
      expect(first.find((p) => p.id.pid === b)?.owner).toMatchObject({
        kind: "command",
        threadId: "two",
      });
      expect(first.find((p) => p.id.pid === mcp)?.owner.kind).not.toBe("command");
      expect(first.find((p) => p.id.pid === f.id)?.owner.kind).toBe("agent");
      expect((await f.sample()).find((p) => p.id.pid === a)?.cpuPercent).toBeGreaterThanOrEqual(0);
      f.flags.fail = true;
      expect(await run(f.source.sample)).toEqual({
        coverage: "ready",
        programs: [],
        unread: new Set([String(f.id)]),
        unreadPids: new Map([[String(f.id), null]]),
      });
      expect(await run(f.source.end(command.id, Effect.succeed(true)))).toEqual({
        kind: "incomplete",
        left: null,
      });
      f.flags.fail = false;
      for (const field of ["reuse", "deny"] as const) {
        f.flags[field] = true;
        expect(await run(f.source.end(command.id, Effect.succeed(true)))).toEqual({
          kind: "incomplete",
          left: command.processes,
        });
        f.flags[field] = false;
      }
      expect(await run(f.source.end(command.id, Effect.succeed(false)))).toEqual({
        kind: "incomplete",
        left: command.processes,
      });
      expect((await f.sample()).some((p) => p.id.pid === a)).toBe(true);
      expect(await run(f.source.end(command.id, Effect.succeed(true)))).toEqual({ kind: "closed" });
      const left = (await f.sample()).map((p) => p.id.pid);
      expect(left).toContain(b);
      expect(left).toContain(mcp);
      expect(left).not.toContain(a);
      expect(neighbour.exitCode).toBeNull();
    } finally {
      neighbour.kill();
      f.cleanup();
    }
  });
  it("keeps the shell identity across exit and counts a natural ending", async () => {
    const f = await setup();
    try {
      const a = await f.send("start", "one");
      const b = await f.send("start", "two");
      const first = await f.sample();
      const id = first.find((p) => p.id.pid === a)!.id;
      const second = first.find((p) => p.id.pid === b)!.id;
      await f.send("child", undefined, a);
      await f.send("finish", undefined, a);
      const orphan = (await f.sample()).find((p) => p.id.pid === a)!;
      expect(orphan.id).toEqual(id);
      expect(orphan.names).toContain("node.exe");
      expect(await run(f.source.end(id, Effect.succeed(true)))).toEqual({ kind: "closed" });
      await f.send("finish", undefined, b);
      expect(await run(f.source.end(second, Effect.succeed(true)))).toEqual({
        kind: "already-ended",
      });
    } finally {
      f.cleanup();
    }
  });
  it("discovers a new child during close and revalidates once", async () => {
    const f = await setup();
    try {
      const a = await f.send("start", "one");
      const p = (await f.sample()).find((row) => row.id.pid === a)!;
      let count = 0;
      const result = await run(
        f.source.end(
          p.id,
          Effect.promise(async () => {
            count++;
            await f.send("child", undefined, a);
            await f.sample();
            return true;
          }),
        ),
      );
      expect(result).toEqual({ kind: "closed" });
      expect(count).toBe(1);
      expect((await f.sample()).every((p) => p.owner.kind === "agent")).toBe(true);
    } finally {
      f.cleanup();
    }
  });
  it("distinguishes a real cmd shell from a child with only inherited thread and session marks", async () => {
    const f = await setup();
    try {
      const pid = await f.send("shell", "one");
      const helper = await f.send("mcp", "one");
      const programs = await f.sample();
      const cmd = programs.find((p) => p.id.pid === pid)!;
      expect(cmd.names).toContain("cmd.exe");
      expect(cmd.owner.kind).toBe("command");
      expect(programs.find((p) => p.id.pid === helper)?.owner.kind).toBe("unresolved");
      expect(await run(f.source.end(cmd.id, Effect.succeed(true)))).toEqual({ kind: "closed" });
      expect((await f.sample()).some((p) => p.id.pid === helper)).toBe(true);
    } finally {
      f.cleanup();
    }
  });
  it("refuses a target newly registered as another agent root at revalidation", async () => {
    const f = await setup();
    try {
      const pid = await f.send("start", "one");
      const cmd = (await f.sample()).find((p) => p.id.pid === pid)!;
      const result = await run(
        f.source.end(
          cmd.id,
          Effect.sync(() => {
            f.flags.extraRoot = pid;
            return true;
          }),
        ),
      );
      expect(result.kind).toBe("incomplete");
      expect((await f.sample()).find((p) => p.id.pid === pid)?.owner.kind).toBe("agent");
    } finally {
      f.cleanup();
    }
  });
  it("waits for a console host to exit after its client without another authorization", async () => {
    const f = await setup();
    try {
      const pid = await f.send("start", "one");
      const host = await f.send("late", undefined, pid);
      f.names.set(host, "conhost.exe");
      const command = (await f.sample()).find((p) => p.id.pid === pid)!;
      let calls = 0;
      const result = await run(
        f.source.end(
          command.id,
          Effect.sync(() => ++calls === 1),
        ),
      );
      expect(result).toEqual({ kind: "closed" });
      expect(calls).toBe(1);
      expect(f.jobs()[0]?.pids).not.toContain(host);
    } finally {
      f.cleanup();
    }
  });
  it("natively ends a unique Claude command after revalidation and gives its thread one notice", async () => {
    const f = await setup();
    try {
      f.flags.agent = "claude";
      f.names.set(f.id, "claude.exe");
      const pid = await f.send("claude-shell");
      const cmd = (await f.sample()).find((row) => row.id.pid === pid)!;
      f.backgroundCommands.bind((thread) =>
        thread === "provider" ? [{ kind: "command", taskId: "server" }] : [],
      );
      expect((await run(f.source.end(cmd.id, Effect.succeed(false), "user"))).kind).toBe(
        "incomplete",
      );
      expect(f.order).toEqual([]);
      const check = Effect.sync(() => {
        f.order.push("authorized");
        return true;
      });
      expect(await run(f.source.end(cmd.id, check, "user"))).toEqual({ kind: "closed" });
      expect(f.order).toEqual(["authorized", "end"]);
      expect(
        f.backgroundCommands.take(
          "provider",
          "<task-notification><task-id>server</task-id><status>failed</status>",
        ),
      ).toContain("user");

      expect(
        f.backgroundCommands.take(
          "provider",
          "<task-notification><task-id>server</task-id><status>failed</status>",
        ),
      ).toBeUndefined();
    } finally {
      f.cleanup();
    }
  });
  it("requires the live Claude session, root PID and complete shell environment", async () => {
    const f = await setup();
    try {
      f.flags.agent = "claude";
      f.names.set(f.id, "claude.exe");
      const good = await f.send("claude-shell");
      const nested = await f.send("start");
      f.names.set(nested, "claude.exe");
      const nestedChild = await f.send("nested", undefined, nested);
      const protectedPids = [nested, nestedChild];
      for (const op of ["hook", "mcp", "pid", "session", "project"])
        protectedPids.push(await f.send("claude-" + op));
      const rows = await f.sample();
      const commands = rows.filter((p) => p.owner.kind === "command");
      expect(commands.map((p) => p.id.pid)).toEqual([good]);
      for (const pid of protectedPids)
        expect(rows.find((p) => p.id.pid === pid)?.owner.kind).toBe("unresolved");
      const cmd = commands[0]!;
      f.flags.session = "cleared";
      expect((await f.sample()).find((p) => p.id.pid === good)?.owner.kind).toBe("unresolved");
      expect((await run(f.source.end(cmd.id, Effect.succeed(true)))).kind).toBe("incomplete");
      f.flags.session = "provider";
      expect(await run(f.source.end(cmd.id, Effect.succeed(true)))).toEqual({ kind: "closed" });
      const left = await f.sample();
      for (const pid of protectedPids) expect(left.some((p) => p.id.pid === pid)).toBe(true);
    } finally {
      f.cleanup();
    }
  });
  it("retries one job, keeps its neighbour visible and counts CPU of a new process", async () => {
    const f = await setup();
    try {
      const g = await setup();
      const all = windowsSource(
        f.api,
        () => [...f.jobs(), ...g.jobs()],
        projects,
        NodeOS.cpus().length,
        () => Effect.succeed([]),
      );
      try {
        await run(all.source.sample);
        const pid = await f.send("shell", "one");
        f.flags.transient = pid;
        const recovered = await run(all.source.sample);
        if (recovered.coverage !== "ready") throw Error("Sample unavailable");
        expect(recovered.unread).toBeUndefined();
        const cmd = recovered.programs.find((p) => p.id.pid === pid)!;
        expect(cmd.cpuPercent).toBeGreaterThanOrEqual(0);
        f.flags.unopenable = pid;
        const partial = await run(all.source.sample);
        if (partial.coverage !== "ready") throw Error("Sample unavailable");
        expect(partial.unread).toEqual(new Set([String(f.id)]));
        expect(partial.programs.some((p) => p.id.pid === g.id)).toBe(true);
        expect((await run(all.source.end(cmd.id, Effect.succeed(true)))).kind).toBe("incomplete");
        f.flags.unopenable = 0;
        expect((await f.sample()).some((p) => p.id.pid === pid)).toBe(true);
      } finally {
        all.release();
        g.cleanup();
      }
    } finally {
      f.cleanup();
    }
  });
  it("drops a process that exited between enumeration and opening without losing the session", async () => {
    const f = await setup();
    try {
      const pid = await f.send("start", "one");
      const stale = f.jobs();
      await f.send("finish", undefined, pid);
      let first = true;
      const scan = windowsSource(
        f.api,
        () => {
          if (first) {
            first = false;
            return stale;
          }
          return f.jobs();
        },
        projects,
        1,
        () => Effect.succeed([]),
      );
      try {
        const result = await run(scan.source.sample);
        if (result.coverage !== "ready") throw Error("Sample unavailable");
        expect(result.unread).toBeUndefined();
        expect(result.programs.some((p) => p.id.pid === pid)).toBe(false);
        expect(result.programs.some((p) => p.id.pid === f.id)).toBe(true);
      } finally {
        scan.release();
      }
    } finally {
      f.cleanup();
    }
  });
  it.each(["cmd", "ps", "bash", "exec", "claude"])(
    "finds the first surviving process after %s exits before sampling",
    async (flavor) => {
      const f = await setup();
      try {
        if (flavor === "claude") {
          f.flags.agent = "claude";
          f.names.set(f.id, "claude.exe");
        }
        const neighbours = [];
        for (const kind of ["unmarked", "hook", "mcp"])
          neighbours.push(await f.send("orphan-" + kind));
        const pid = await f.send("orphan-" + flavor, flavor === "claude" ? undefined : "one");
        expect(pid).toBeGreaterThan(0);
        const rows = await f.sample();
        const commands = rows.filter((p) => p.owner.kind === "command");
        expect(commands).toHaveLength(1);
        const command = commands[0]!;
        if (command.id.pid !== pid) {
          expect(["bash", "exec"]).toContain(flavor);
          expect(command.names).toContain("bash.exe");
        }
        expect(command.owner).toMatchObject({ kind: "command", threadId: "one" });
        expect(command.names).toContain("node.exe");
        for (const other of neighbours)
          expect(rows.find((p) => p.id.pid === other)?.owner.kind).toBe("unresolved");
        expect(await run(f.source.end(command.id, Effect.succeed(true)))).toEqual({
          kind: "closed",
        });
        const live = f.jobs()[0]?.pids;
        expect(live).not.toContain(pid);
        for (const other of neighbours) expect(live).toContain(other);
      } finally {
        f.cleanup();
      }
    },
  );
  it("never bypasses an unrecognized live parent or groups siblings by a dead PID alone", async () => {
    const f = await setup();
    try {
      const parent = await f.send("start", "one");
      f.names.delete(parent);
      const a = await f.send("child", undefined, parent);
      const b = await f.send("child", undefined, parent);
      const before = await f.sample();
      for (const pid of [parent, a, b])
        expect(before.find((p) => p.id.pid === pid)?.owner.kind).toBe("unresolved");
      await f.send("finish", undefined, parent);
      const after = await f.sample();
      for (const pid of [a, b])
        expect(after.find((p) => p.id.pid === pid)?.owner.kind).toBe("unresolved");
    } finally {
      f.cleanup();
    }
  });
  it.each(["missing", "contradictory"])(
    "rejects %s root evidence for orphan commands",
    async (mode) => {
      const f = await setup();
      try {
        if (mode === "contradictory") {
          f.flags.inherited = true;
          await f.sample();
          f.flags.inherited = false;
        }
        const pid = await f.send("orphan-cmd", "one");
        f.flags.noRoot = mode === "missing";
        expect((await f.sample()).find((p) => p.id.pid === pid)?.owner.kind).toBe("unresolved");
      } finally {
        f.cleanup();
      }
    },
  );
  it("requires a clean provider parent and a proven provider", async () => {
    const f = await setup();
    try {
      const a = await f.send("start", "one");
      f.flags.inherited = true;
      expect((await f.sample()).find((p) => p.id.pid === a)?.owner.kind).toBe("unresolved");
      f.flags.inherited = false;
      f.flags.agent = "claude";
      expect((await f.sample()).find((p) => p.id.pid === a)?.owner.kind).toBe("unresolved");
    } finally {
      f.cleanup();
    }
  });
  it.effect("isolates disk failures and stops on the last viewer", () =>
    Effect.gen(function* () {
      let stops = 0,
        updates = 0;
      const folders = folderUsage("fixture", async () => ({
        update() {
          updates++;
          throw new Error("worker unavailable");
        },
        finished: () => undefined,
        stop: async () => {
          stops++;
        },
      }));
      expect(folders.snapshot(["fixture"])).toBeUndefined();
      expect(updates).toBe(0);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const tick = yield* folders.watch;
          yield* tick;
          yield* Effect.scoped(Effect.asVoid(folders.watch));
          expect(stops).toBe(0);
          expect(updates).toBe(1);
        }),
      );
      expect(stops).toBe(1);
    }),
  );
  it("goes on where it stopped, and counts every file once", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "programs-"));
    const root = NodePath.join(temp, "root");
    try {
      for (let i = 0; i < 20; i++) {
        const folders = Array.from({ length: 50 }, (_, j) => NodePath.join(root, "a" + i, "b" + j));
        await Promise.all(
          folders.map(async (folder) => {
            await NodeFSP.mkdir(folder, { recursive: true });
            await NodeFSP.writeFile(NodePath.join(folder, "file"), "1234567");
          }),
        );
      }
      const disk = await sizes(temp);
      let visits = 0;
      let known: ReturnType<ReturnType<typeof disk.update>> = null;
      while (!known || known.partial) {
        expect(++visits).toBeLessThan(200);
        const now = 1800000000000;
        const get = disk.update([root], now);
        const running = disk.finished();
        const stopped = Promise.all([disk.stop(), disk.stop()]);
        // A page that comes back at once waits for what the last measurement knows.
        disk.update([root], now);
        expect(disk.finished()).toBe(running);
        await stopped;
        known = get(root);
      }
      expect(visits).toBeGreaterThan(1);
      expect(known.bytes).toBe(20 * 50 * 7);
    } finally {
      await NodeFSP.rm(temp, { recursive: true, force: true });
    }
  });
  it("skips junctions and nested roots, records unreadable roots, and restores sizes", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "programs-"));
    const root = NodePath.join(temp, "root"),
      child = NodePath.join(root, "child"),
      bad = NodePath.join(temp, "denied");
    const acl = (...args: string[]) =>
      NodeChildProcess.execFileSync(
        NodePath.join(process.env.SystemRoot!, "System32", "icacls.exe"),
        [bad, ...args],
        { windowsHide: true, stdio: "ignore" },
      );
    const link = NodePath.join(temp, "link");
    const missing = NodePath.join(temp, "missing");
    const paths = [root, child, bad, NodePath.join(link, "child"), missing];
    const disk = await sizes(temp);
    try {
      await NodeFSP.mkdir(bad);
      acl("/deny", "*S-1-1-0:(RD)");
      await expect(NodeFSP.readdir(bad)).rejects.toBeDefined();
      await NodeFSP.mkdir(child, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(root, "one"), "123");
      await NodeFSP.writeFile(NodePath.join(child, "two"), "12345");
      await NodeFSP.symlink(root, NodePath.join(root, "loop"), "junction");
      await NodeFSP.symlink(root, link, "junction");
      const now = 1800000000000;
      const get = disk.update(paths, now);
      const running = disk.finished();
      disk.update([...paths, NodePath.join(temp, "added")], now);
      expect(disk.finished()).toBe(running);
      await disk.finished();
      expect(get(root)).toMatchObject({ bytes: 3, partial: false });
      expect(get(child)).toMatchObject({ bytes: 5, partial: false });
      expect(get(bad)).toBeNull();
      expect(get(NodePath.join(link, "child"))).toBeNull();
      expect(get(missing)).toBeNull();
      await NodeFSP.mkdir(missing);
      disk.update(paths, now + 60000);
      await disk.finished();
      expect(get(missing)?.bytes).toBe(0);
      await disk.stop();
      const next = await sizes(temp);
      try {
        expect(next.update(paths, Date.parse(get(root)!.measuredAt))(normalize(root))).toEqual(
          get(root),
        );
        await next.finished();
        expect(next.update([root, child], Date.parse(get(root)!.measuredAt))(child)).toEqual(
          get(child),
        );
        expect(next.finished()).toBeUndefined();
        const merged = next.update([root], Date.parse(get(root)!.measuredAt));
        await next.finished();
        expect(merged(root)?.bytes).toBe(8);
      } finally {
        await next.stop();
      }
    } finally {
      await disk.stop();
      acl("/remove:d", "*S-1-1-0");
      await NodeFSP.rm(temp, { recursive: true, force: true });
    }
  });
  it.skipIf(!process.env.PROGRAM_SOURCE_BENCH)("measures 20 live agent jobs", async () => {
    const fixtures: Awaited<ReturnType<typeof setup>>[] = [];
    const cores = NodeOS.cpus().length;
    const all = windowsSource(
      {
        ...nativeWindows(),
        acquire(pid, terminate) {
          return (fixtures.find((f) => f.names.has(pid)) ?? fixtures[0]!).api.acquire(
            pid,
            terminate,
          );
        },
      },
      () => fixtures.flatMap((f) => f.jobs()),
      projects,
      cores,
      () => Effect.succeed([]),
    );
    try {
      for (let i = 0; i < 20; i++) {
        const f = await setup();
        fixtures.push(f);
        await f.send("start", "thread" + i);
      }
      const once = async () => {
        const sample = await run(all.source.sample);
        expect(sample.coverage).toBe("ready");
        if (sample.coverage === "ready")
          expect(sample.programs.filter((p) => p.owner.kind === "command")).toHaveLength(20);
      };
      await once();
      const start = process.cpuUsage();
      // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Opt-in benchmark, no timing assertion.
      const wall = process.hrtime.bigint();
      for (let i = 0; i < 40; i++) await once();
      const cpu = process.cpuUsage(start);
      const ms = (cpu.user + cpu.system) / 40000;
      await run(
        Effect.log({
          cores,
          ms,
          // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Opt-in benchmark, no timing assertion.
          wallMs: Number(process.hrtime.bigint() - wall) / 40000000,
          percent: (ms / 5000 / cores) * 100,
        }),
      );
    } finally {
      all.release();
      for (const f of fixtures) f.cleanup();
    }
  });
});

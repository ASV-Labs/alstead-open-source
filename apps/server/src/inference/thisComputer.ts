// @effect-diagnostics nodeBuiltinImport:off - Effect has no hostname or network interface query.
import * as NodeOS from "node:os";

/** What names this computer: its hostname and, where asked for, its own network addresses. */
export interface ThisComputer {
  readonly hostname: string;
  readonly addresses: ReadonlyArray<string>;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const bare = (host: string) =>
  host
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[(.*)\]$/, "$1");

/** Whether `host` names this computer: a loopback address, its hostname, or one of `addresses`. */
export function namesThisComputer(host: string, computer: ThisComputer): boolean {
  const lower = host.toLowerCase().replace(/\.$/, "");
  const own = computer.hostname.toLowerCase();
  return (
    LOOPBACK_HOSTS.has(lower) ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower) ||
    lower === own ||
    lower === own.split(".")[0] ||
    computer.addresses.some((address) => bare(address) === bare(lower))
  );
}

/** This computer's hostname and the addresses its network interfaces hold right now. */
export function readThisComputer(): ThisComputer {
  return {
    hostname: NodeOS.hostname(),
    addresses: Object.values(NodeOS.networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .map((entry) => entry.address),
  };
}
